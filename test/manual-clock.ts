import type { Cancel, Scheduler } from "../src/domain/ports";

type Timer = { readonly at: number; readonly run: () => void };

export class ManualClock implements Scheduler {
	#now: number;
	readonly #timers = new Set<Timer>();

	constructor(start: number) {
		this.#now = start;
	}

	now(): number {
		return this.#now;
	}

	schedule(delayMs: number, run: () => void): Cancel {
		const timer: Timer = { at: this.#now + Math.max(0, delayMs), run };
		this.#timers.add(timer);
		return () => {
			this.#timers.delete(timer);
		};
	}

	jump(to: number): void {
		this.#now = to;
	}

	fireDue(): void {
		for (let timer = this.#next(this.#now); timer !== undefined; timer = this.#next(this.#now)) this.#fire(timer);
	}

	async pass(ms: number): Promise<void> {
		await this.until(() => false, ms);
	}

	async until(done: () => boolean, timeoutMs: number): Promise<boolean> {
		const deadline = this.#now + timeoutMs;
		for (;;) {
			await new Promise<void>((resolve) => setImmediate(resolve));
			if (done()) return true;
			const timer = this.#next(deadline);
			if (timer === undefined) {
				this.#now = deadline;
				await new Promise<void>((resolve) => setImmediate(resolve));
				return done();
			}
			this.#now = timer.at;
			this.#fire(timer);
		}
	}

	#fire(timer: Timer): void {
		this.#timers.delete(timer);
		timer.run();
	}

	#next(limit: number): Timer | undefined {
		let next: Timer | undefined;
		for (const timer of this.#timers) if (timer.at <= limit && (next === undefined || timer.at < next.at)) next = timer;
		return next;
	}
}
