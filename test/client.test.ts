import { expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { parseRunId } from "../src/domain/model";
import type { ServerFrame } from "../src/domain/protocol";
import { K1Client } from "../src/extension/client";
import { onCleanup, registerCleanup, respond, service } from "./extension-fixture";

registerCleanup();

const runId = parseRunId("r1")!;

function client(path: string, reconnectDelayMs?: number): K1Client {
	const value = new K1Client(
		path,
		{ session: "client-test" },
		(frame) => frame as ServerFrame,
		() => {},
		reconnectDelayMs,
	);
	onCleanup(() => value.close());
	return value;
}

test("client without a service returns NoService; failed hello sends no target request", async () => {
	const missing = client(`/tmp/no-pb-service-${randomUUID()}`);
	const reply = await missing.request({ op: "runs", args: {} });
	expect(reply.ok).toBe(false);
	if (!reply.ok) expect(reply.error.code).toBe("NoService");
	const s = await service();
	s.handler = (_frame, connection) => connection.destroy();
	const c = client(s.endpoint);
	const beforeHello = await c.request({ op: "post", args: { run: runId, kind: "update", text: "x" } });
	expect(beforeHello.ok).toBe(false);
	if (!beforeHello.ok) expect(beforeHello.error.code).toBe("NoService");
	expect(s.ops()).toEqual(["hello"]);
});

test("in-flight disconnect is Disconnected; the reconnect timer sends only hello; close stops retries on the real clock", async () => {
	const s = await service();
	s.handler = (frame, connection) => {
		if (frame.op === "hello") respond(connection, frame, { blocks: [], runs: [] });
		else connection.destroy();
	};
	const reconnectDelayMs = 100;
	const c = client(s.endpoint, reconnectDelayMs);
	const reply = await c.request({ op: "post", args: { run: runId, kind: "update", text: "x" } });
	expect(reply.ok).toBe(false);
	if (!reply.ok) expect(reply.error.code).toBe("Disconnected");
	await s.nextFrame("hello");
	expect(s.ops()).toEqual(["hello", "post", "hello"]);
	c.close();
	await Bun.sleep(reconnectDelayMs + 150);
	expect(s.ops()).toEqual(["hello", "post", "hello"]);
});

test("a reply frame far above the host's write high-water mark reassembles into the result and its raw text", async () => {
	const s = await service();
	const text = `你好🌟${"x".repeat(5 * 1024 * 1024)}`;
	const result = { entries: [{ seq: 1, text }] };
	s.handler = (frame, connection) => respond(connection, frame, frame.op === "hello" ? { blocks: [], runs: [] } : result);
	const reply = await client(s.endpoint).request({ op: "timeline", args: {} });
	if (!reply.ok) throw new Error(`${reply.error.code}: ${reply.error.message}`);
	expect(reply.result).toEqual(result);
	expect(reply.raw).toBe(JSON.stringify(result));
});

test("a bad reply line closes the connection and in-flight requests fail Disconnected", async () => {
	const s = await service();
	s.handler = (frame, connection) =>
		frame.op === "hello" ? respond(connection, frame, { blocks: [], runs: [] }) : connection.send("not-json");
	const reply = await client(s.endpoint).request({ op: "compile", args: { blocks: [] } });
	expect(reply.ok).toBe(false);
	if (!reply.ok) expect(reply.error.code).toBe("Disconnected");
	expect(s.ops()).toEqual(["hello", "compile"]);
});
