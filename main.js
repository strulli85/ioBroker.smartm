"use strict";

/*
 * Created with @iobroker/create-adapter v2.6.5
 */

// The adapter-core module gives you access to the core ioBroker functions
// you need to create an adapter
const utils = require("@iobroker/adapter-core");
const axios = require("axios");

/** Pause between two polls in ms */
const POLL_INTERVAL = 60 * 1000;

/** Minimum time between two requests of the statistics in ms, they change slower than the flow data */
const STATISTICS_INTERVAL = 10 * 60 * 1000;

/** Pauses in ms after the first, second, ... failed poll in a row, the last one is used for all further ones */
const RETRY_DELAYS = [1, 2, 5, 15].map(minutes => minutes * 60 * 1000);

class Smartm extends utils.Adapter {
	/**
	 * @param {Partial<utils.AdapterOptions>} [options] - some options
	 */
	constructor(options) {
		super({
			...options,
			name: "smartm",
		});

		axios.defaults.timeout = 120000;
		this.accessToken = null;
		this.powerStationIds = [];
		this.failedPolls = 0;
		/** Start of the last poll that read the statistics successfully, in ms of the monotonic clock */
		this.lastStatistics = -Infinity;
		this.abortController = new AbortController();
		/** @type {ioBroker.Timeout | undefined} */
		this.pollTimeout = undefined;

		this.on("ready", this.onReady.bind(this));
		this.on("unload", this.onUnload.bind(this));
	}

	/**
	 * Is called when databases are connected and adapter received configuration.
	 */
	async onReady() {
		if (!this.config.server) {
			this.setState("info.connection", false, true);
			this.terminate(
				`Server is empty - please check instance configuration of ${this.namespace}`,
				utils.EXIT_CODES.INVALID_ADAPTER_CONFIG,
			);
			return;
		}

		if (!this.config.username || !this.config.password) {
			this.setState("info.connection", false, true);
			this.terminate(
				`User name and/or user password empty - please check instance configuration of ${this.namespace}`,
				utils.EXIT_CODES.INVALID_ADAPTER_CONFIG,
			);
			return;
		}

		await this.poll();
	}

	/**
	 * Is called when adapter shuts down - callback has to be called under any circumstances!
	 *
	 * @param {() => void} callback - callback function
	 */
	onUnload(callback) {
		try {
			this.clearTimeout(this.pollTimeout);
			this.abortController.abort();
			this.setState("info.connection", false, true);
			callback();
		} catch (error) {
			this.log.error(`Error in Unload Function: ${error}`);
			callback();
		}
	}

	/*
	 * Read the flow data, and the statistics if they are due, and schedule the next poll afterwards.
	 * This is the only place that starts a timer, so there is never more than one poll or login at the same time.
	 */
	async poll() {
		const start = performance.now();
		let delay = POLL_INTERVAL;
		try {
			if (!this.accessToken) {
				await this.login();
			}
			await this.reloadFlowData();
			if (start - this.lastStatistics >= STATISTICS_INTERVAL) {
				await this.reloadStatistics();
				this.lastStatistics = start;
			}
			this.failedPolls = 0;
		} catch (error) {
			if (this.abortController.signal.aborted) {
				//adapter is stopping
				return;
			}
			//the token may be expired, so login again with the next poll
			this.accessToken = null;
			this.setState("info.connection", false, true);

			delay = RETRY_DELAYS[Math.min(this.failedPolls, RETRY_DELAYS.length - 1)];
			this.failedPolls++;
			const message = `${error.message} - next attempt in ${delay / 60000} minute(s)`;
			if (this.failedPolls === 1) {
				this.log.error(message);
			} else {
				//do not repeat the error with every attempt
				this.log.debug(message);
			}
		}

		if (!this.abortController.signal.aborted) {
			this.pollTimeout = this.setTimeout(() => this.poll(), delay);
		}
	}

	/*
	 * Login to smart-m server and obtain access token
	 */
	async login() {
		this.log.info(`login to smart-m server ${this.config.server}`);

		const result = await this.request("login", "post", "/backend/slenergy-sys/sys/login", {
			captcha: "",
			checkKey: "",
			username: this.config.username,
			password: this.config.password,
			remember_me: true,
		});
		this.log.info("Login successful");
		this.setState("info.connection", true, true);
		this.accessToken = result.token;
		await this.parseUserInfo(result.userInfo);
		await this.parsePowerStationList(result.powerStationList);
	}

	/*
	 * Send a request to the smart-m server and return the result, throws an error if it was not successful
	 * @param {string} name - name of the request for log messages
	 * @param {"get" | "post"} method - http method
	 * @param {string} path - path on the server
	 * @param {object} [data] - body of the request
	 */
	async request(name, method, path, data) {
		let response;
		try {
			response = await axios.request({
				method,
				url: `https://${this.config.server}${path}`,
				data,
				headers: this.accessToken ? { "X-Access-Token": this.accessToken } : {},
				signal: this.abortController.signal,
			});
		} catch (error) {
			throw new Error(`${name} failed: ${error.message}`, { cause: error });
		}
		if (!response.data?.success) {
			throw new Error(`${name} failed: ${JSON.stringify(response.data)}`);
		}
		return response.data.result;
	}

	/*
	 * parse UserInfo from login response
	 * @param {object} userInfo - user info object from login response
	 */
	async parseUserInfo(userInfo) {
		this.log.debug("Parsing user info");

		//create subtree for userInfo
		await this.setObjectNotExists("userInfo", {
			type: "channel",
			common: {
				name: "Benutzerinformationen",
			},
			native: {},
		});

		await this.parseData("userInfo", userInfo);
	}

	/*
	 * parse PowerStationList from login response
	 * @param {array} powerStationList - array of power station objects from login response
	 */
	async parsePowerStationList(powerStationList) {
		this.log.debug("Parsing power station list");

		//create subtree for powerStationList
		await this.setObjectNotExists("powerStationList", {
			type: "channel",
			common: {
				name: "Anlageninformationen",
			},
			native: {},
		});

		//create a subtree for each powerStation
		this.powerStationIds = [];
		for (const powerStation of powerStationList || []) {
			this.powerStationIds.push(powerStation.id);
			await this.setObjectNotExists(`powerStationList.${powerStation.id}`, {
				type: "device",
				common: {
					name: powerStation.powerStationName,
				},
				native: {},
			});

			//fill each powerStation subtree with data
			await this.parseData(`powerStationList.${powerStation.id}`, powerStation);
		}
	}

	/*
	 * Reload flow data for all power stations
	 */
	async reloadFlowData() {
		for (const powerStationId of this.powerStationIds) {
			this.log.debug(`Reloading flow data of plant ${powerStationId}`);
			const currentDate = new Date();
			const result = await this.request(
				"reading flow data",
				"post",
				"/backend/slenergy-ops/ops/energy/storage/home/flow",
				{
					powerStationId: powerStationId,
					year: currentDate.getFullYear(),
					month: currentDate.getMonth() + 1, //month is zero based
					day: currentDate.getDate(),
				},
			);
			await this.saveResult(this.name2id(`powerStationList.${powerStationId}.flow`), result);
		}
	}

	/*
	 * Reload statistics for all power stations
	 */
	async reloadStatistics() {
		for (const powerStationId of this.powerStationIds) {
			this.log.debug(`Reloading statistics of plant ${powerStationId}`);
			const result = await this.request(
				"reading statistics",
				"get",
				`/backend/slenergy-ops/ops/energy/storage/overview-statistics/${powerStationId}`,
			);
			await this.saveResult(this.name2id(`powerStationList.${powerStationId}.statistics`), result);
		}
	}

	/*
	 * Save the result of a request below a channel
	 * @param {string} channelId - id of the channel
	 * @param {object} result - result of the request
	 */
	async saveResult(channelId, result) {
		this.log.debug(`${channelId}: ${JSON.stringify(result)}`);
		await this.setObjectNotExists(channelId, {
			type: "channel",
			common: {
				name: channelId,
			},
			native: {},
		});
		await this.parseData(channelId, result);
	}

	async parseData(parentIoBrokerId, jsonObject) {
		const objectKeys = Object.keys(jsonObject || {});
		for (const key of objectKeys) {
			const jsType = typeof jsonObject[key];
			const iobId = this.name2id(`${parentIoBrokerId}.${key}`);

			if (jsType === "object") {
				if (jsonObject[key] !== null) {
					await this.setObjectNotExists(iobId, {
						type: "channel",
						common: {
							name: iobId,
						},
						native: {},
					});
					await this.parseData(iobId, jsonObject[key]);
				}
			} else {
				//create state
				switch (jsType) {
					case "number":
						await this.setObjectNotExists(iobId, {
							type: "state",
							common: {
								name: iobId,
								type: "number",
								role: "value",
								read: true,
								write: false,
							},
							native: {},
						});
						break;
					case "boolean":
						await this.setObjectNotExists(iobId, {
							type: "state",
							common: {
								name: iobId,
								type: "boolean",
								role: "indicator",
								read: true,
								write: false,
							},
							native: {},
						});
						break;
					case "string":
					default:
						await this.setObjectNotExists(iobId, {
							type: "state",
							common: {
								name: iobId,
								type: "string",
								role: "text",
								read: true,
								write: false,
							},
							native: {},
						});
				}

				this.setStateChanged(iobId, jsonObject[key], true);
			}
		}
	}

	name2id(pName) {
		return (pName || "").replace(this.FORBIDDEN_CHARS, "_");
	}
}

if (require.main !== module) {
	// Export the constructor in compact mode
	/**
	 * @param {Partial<utils.AdapterOptions>} [options] - some options
	 */
	module.exports = options => new Smartm(options);
} else {
	// otherwise start the instance directly
	new Smartm();
}
