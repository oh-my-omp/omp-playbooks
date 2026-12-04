import type * as zod from "@oh-my-pi/omptype/zod";
import type { MessageRenderer } from "@oh-my-pi/pi-coding-agent";
import { type JSX, type JSXNode, jsx } from "@oh-my-pi/pi-tui";
import { replaceTabs } from "@oh-my-pi/pi-tui/text/width";
import { sanitizeText } from "@oh-my-pi/pi-utils";
import { tr } from "../../omomp-shared/i18n";
import type { EventPayload } from "../domain/protocol";

export const PLAYBOOK_EVENT = "playbook-event";

type NoticedEvent = Exclude<EventPayload, { readonly event: "interrupted" | "agents_requested" }>;

export type PlaybookEventEntry =
	| ({ readonly doc: string } & NoticedEvent)
	| { readonly doc: string; readonly event: "coordinator_assigned" };

export interface PlaybookEventDetails {
	readonly events: readonly PlaybookEventEntry[];
}

type Zod = typeof zod;
type Message = Parameters<MessageRenderer<unknown>>[0];

type EventView =
	| {
			readonly doc: string;
			readonly event: "launch_requested";
			readonly data: { readonly run?: string; readonly blocks: readonly string[] };
	  }
	| {
			readonly doc: string;
			readonly event: "block_changed";
			readonly data: { readonly launch: { readonly id: string; readonly run?: string }; readonly changed: readonly string[] };
	  }
	| {
			readonly doc: string;
			readonly event: "stop_requested";
			readonly data: { readonly run?: string; readonly block: string; readonly launches: readonly { readonly id: string }[] };
	  }
	| {
			readonly doc: string;
			readonly event: "status_changed";
			readonly data: { readonly run?: string; readonly block: string; readonly status: string };
	  }
	| { readonly doc: string; readonly event: "update_due"; readonly data: { readonly run: string } }
	| {
			readonly doc: string;
			readonly event: "revision_requested";
			readonly data: { readonly run?: string; readonly block: string; readonly revision: number };
	  }
	| { readonly doc: string; readonly event: "coordinator_assigned" };

function eventSchema(z: Zod): zod.ZodLikeSchema<EventView> {
	const doc = z.string();
	const run = z.string().optional();
	const block = z.string();
	return z.union([
		z.object({ doc, event: z.literal("launch_requested"), data: z.object({ run, blocks: z.array(block) }) }),
		z.object({
			doc,
			event: z.literal("block_changed"),
			data: z.object({ launch: z.object({ id: z.string(), run }), changed: z.array(block) }),
		}),
		z.object({
			doc,
			event: z.literal("stop_requested"),
			data: z.object({ run, block, launches: z.array(z.object({ id: z.string() })) }),
		}),
		z.object({ doc, event: z.literal("status_changed"), data: z.object({ run, block, status: z.string() }) }),
		z.object({ doc, event: z.literal("update_due"), data: z.object({ run: z.string() }) }),
		z.object({ doc, event: z.literal("revision_requested"), data: z.object({ run, block, revision: z.number() }) }),
		z.object({ doc, event: z.literal("coordinator_assigned") }),
	]);
}

function detailsSchema(z: Zod): zod.ZodLikeSchema<{ readonly events: readonly EventView[] }> {
	return z.object({ events: z.array(eventSchema(z)) });
}

function node<K extends keyof JSX.IntrinsicElements>(kind: K, props: JSX.IntrinsicElements[K] & Parameters<typeof jsx>[1]): JSXNode {
	return jsx(kind, props);
}

function clean(text: string): string {
	return replaceTabs(sanitizeText(text));
}

function eventLabel(event: EventView["event"]): string {
	switch (event) {
		case "launch_requested":
			return tr("Launch requested", "请求启动");
		case "block_changed":
			return tr("Block changed during a Launch", "Launch 依赖的块被修改");
		case "stop_requested":
			return tr("Stop requested", "请求打断");
		case "status_changed":
			return tr("Status changed", "状态被修改");
		case "update_due":
			return tr("Status update due", "状态更新到期");
		case "revision_requested":
			return tr("Change request submitted", "提交了修改 prompt");
		case "coordinator_assigned":
			return tr("Assigned as coordinator", "被指定为协调者");
		default: {
			const unreachable: never = event;
			return unreachable;
		}
	}
}

type Row = Extract<NonNullable<JSX.IntrinsicElements["kv"]["items"]>, readonly unknown[]>[number];

function ids(values: readonly string[]): string {
	return values.map(clean).join(tr(", ", "、"));
}

function codeRow(k: string, values: readonly string[]): Row {
	return { k, v: [{ t: ids(values), s: "code" }] };
}

function runOf(view: EventView): string | undefined {
	switch (view.event) {
		case "launch_requested":
		case "stop_requested":
		case "status_changed":
		case "revision_requested":
			return view.data.run;
		case "block_changed":
			return view.data.launch.run;
		case "update_due":
			return view.data.run;
		case "coordinator_assigned":
			return undefined;
		default: {
			const unreachable: never = view;
			return unreachable;
		}
	}
}

function specificRows(view: EventView): Row[] {
	const blocks = tr("Blocks", "块");
	switch (view.event) {
		case "launch_requested":
			return [codeRow(blocks, view.data.blocks)];
		case "block_changed":
			return [codeRow(blocks, view.data.changed), codeRow("Launch", [view.data.launch.id])];
		case "stop_requested":
			return [
				codeRow(blocks, [view.data.block]),
				codeRow(
					"Launch",
					view.data.launches.map((launch) => launch.id),
				),
			];
		case "status_changed":
			return [codeRow(blocks, [view.data.block]), { k: tr("Status", "状态"), v: clean(view.data.status) }];
		case "revision_requested":
			return [codeRow(blocks, [view.data.block]), { k: tr("Change request", "修改 prompt"), v: `#${view.data.revision}` }];
		case "update_due":
		case "coordinator_assigned":
			return [];
		default: {
			const unreachable: never = view;
			return unreachable;
		}
	}
}

function eventSection(view: EventView): JSXNode {
	const run = runOf(view);
	const rows: Row[] = [
		{ k: tr("Document", "文档"), v: [{ t: clean(view.doc), s: "path" }] },
		{ k: tr("Event", "事件"), v: eventLabel(view.event) },
		...(run === undefined ? [] : [codeRow("Run", [run])]),
		...specificRows(view),
	];
	return node("section", {
		head: [{ t: "Playbook", s: "strong" }, { t: ` · ${eventLabel(view.event)}` }],
		children: node("kv", { items: rows }),
	});
}

export function playbookEventRenderer(z: Zod): (message: Message) => JSXNode | undefined {
	const schema = detailsSchema(z);
	return (message: Message): JSXNode | undefined => {
		const parsed = schema.safeParse(message.details);
		if (!parsed.success || parsed.data.events.length === 0) return undefined;
		return parsed.data.events.map(eventSection);
	};
}
