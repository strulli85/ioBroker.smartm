"use strict";

// Tests of the communication with the cloud. The adapter class, the network and the clock are replaced by fakes.
const assert = require("node:assert/strict");
const Module = require("node:module");
const sinon = require("sinon");

const MINUTE = 60 * 1000;

class FakeAdapter {
	constructor() {
		this.namespace = "smartm.0";
		this.FORBIDDEN_CHARS = /[^\w.]/g;
		this.config = { server: "example.invalid", username: "user", password: "secret" };
		this.handlers = {};
		this.states = {};
		this.log = { debug: sinon.spy(), info: sinon.spy(), warn: sinon.spy(), error: sinon.spy() };
	}
	on(event, handler) {
		this.handlers[event] = handler;
	}
	setState(id, value) {
		this.states[id] = value;
	}
	setStateChanged(id, value) {
		this.states[id] = value;
	}
	async setObjectNotExists() {}
	setTimeout(callback, ms) {
		return setTimeout(callback, ms);
	}
	clearTimeout(timeout) {
		clearTimeout(timeout);
	}
}

describe("communication with the cloud", () => {
	let clock;
	let adapter;
	let createAdapter;
	/** All requests with their time in minutes */
	let requests;
	let running;
	let maxRunning;
	/** Decides if a request fails: gets the time in minutes and if it is a login, returns an error, a response or nothing */
	let fail;

	const axios = {
		defaults: {},
		request: ({ url, signal, headers }) =>
			new Promise((resolve, reject) => {
				const minute = clock.now / MINUTE;
				const login = url.endsWith("/login");
				const statistics = url.includes("/overview-statistics/");
				requests.push({ minute, login, statistics, token: headers["X-Access-Token"] });
				maxRunning = Math.max(maxRunning, ++running);
				signal.addEventListener("abort", () => reject(new Error("canceled")));
				setTimeout(() => {
					running--;
					const failure = fail(minute, login);
					if (failure instanceof Error) {
						reject(failure);
					} else if (failure) {
						resolve({ data: failure });
					} else {
						const result = login
							? { token: `token${requests.length}`, userInfo: null, powerStationList: [{ id: "1" }] }
							: { power: 42 };
						resolve({ data: { success: true, result } });
					}
				}, 500);
			}),
	};

	const logins = () => requests.filter(request => request.login).length;
	const statistics = () => requests.filter(request => request.statistics).map(({ minute }) => Math.floor(minute));
	const requestsBetween = (from, to) => requests.filter(({ minute }) => minute >= from && minute < to).length;

	before(() => {
		// @ts-expect-error _load is not part of the public API
		const load = Module._load;
		const stub = sinon.stub(Module, /** @type {any} */ ("_load")).callsFake((id, ...args) => {
			if (id === "@iobroker/adapter-core") {
				return { Adapter: FakeAdapter, EXIT_CODES: {} };
			}
			return id === "axios" ? axios : load(id, ...args);
		});
		createAdapter = require("./main.js");
		stub.restore();
	});

	beforeEach(() => {
		clock = sinon.useFakeTimers();
		requests = [];
		running = maxRunning = 0;
		fail = () => undefined;
		adapter = createAdapter({});
		adapter.handlers.ready();
	});

	afterEach(() => {
		adapter.handlers.unload(() => {});
		clock.restore();
	});

	it("reads the flow data once per minute with a single login", async () => {
		await clock.tickAsync(10 * MINUTE);
		assert.equal(logins(), 1);
		const flow = requests.filter(({ login, statistics }) => !login && !statistics).length;
		assert.ok(flow >= 9 && flow <= 10);
		assert.equal(adapter.states["powerStationList.1.flow.power"], 42);
		assert.equal(adapter.states["info.connection"], true);
	});

	it("reads the statistics at the start and then every 10 minutes", async () => {
		await clock.tickAsync(35 * MINUTE);
		assert.deepEqual(statistics(), [0, 10, 20, 30]);
	});

	it("does not read the statistics more often because of a new login, but repeats them if they failed", async () => {
		await clock.tickAsync(5 * MINUTE);
		fail = (_minute, login) => (login ? undefined : new Error("503"));
		await clock.tickAsync(MINUTE);
		fail = () => undefined;
		await clock.tickAsync(3 * MINUTE);
		assert.equal(logins(), 2);
		assert.deepEqual(statistics(), [0]);

		let failed = false;
		fail = () => (requests.at(-1).statistics && !failed ? ((failed = true), new Error("503")) : undefined);
		await clock.tickAsync(6 * MINUTE);
		assert.equal(statistics().length, 3);
		assert.ok(statistics()[2] - statistics()[1] <= 2);
	});

	it("does not send more requests after several short errors", async () => {
		fail = minute => ([10, 20, 30].some(m => Math.abs(minute - m) < 0.6) ? new Error("503") : undefined);
		await clock.tickAsync(60 * MINUTE);
		assert.ok(logins() > 1);
		assert.ok(requestsBetween(40, 60) <= 20 + 2);
		assert.ok(requestsBetween(40, 60) >= 18 + 1);
		assert.equal(maxRunning, 1);
	});

	it("waits longer after repeated errors, logs them once and recovers", async () => {
		fail = minute => (minute < 120 ? new Error("503") : undefined);
		await clock.tickAsync(120 * MINUTE);
		const minutes = requests.map(({ minute }) => Math.floor(minute));
		assert.deepEqual(minutes.slice(0, 6), [0, 1, 3, 8, 23, 38]);
		assert.equal(adapter.log.error.callCount, 1);
		assert.equal(adapter.states["info.connection"], false);

		await clock.tickAsync(20 * MINUTE);
		assert.equal(adapter.states["info.connection"], true);
		assert.ok(requestsBetween(136, 140) >= 3);
	});

	it("waits longer if only the login works", async () => {
		fail = (_minute, login) => (login ? undefined : { success: false });
		await clock.tickAsync(60 * MINUTE);
		assert.ok(logins() <= 7);
	});

	it("logs in again if the token is rejected", async () => {
		await clock.tickAsync(5 * MINUTE);
		fail = (_minute, login) => (login ? undefined : { success: false, message: "Token expired" });
		await clock.tickAsync(MINUTE);
		fail = () => undefined;
		await clock.tickAsync(3 * MINUTE);
		assert.equal(logins(), 2);
		assert.equal(requests.filter(({ login }) => login).at(-1).token, undefined);
		assert.equal(adapter.states["info.connection"], true);
	});

	it("stops when the adapter is unloaded, even during a request", async () => {
		await clock.tickAsync(100);
		const callback = sinon.spy();
		adapter.handlers.unload(callback);
		await clock.tickAsync(60 * MINUTE);
		assert.equal(callback.callCount, 1);
		assert.equal(requests.length, 1);
		assert.equal(clock.countTimers(), 0);
		assert.equal(adapter.log.error.callCount, 0);
		assert.equal(adapter.states["info.connection"], false);
	});
});
