import { parentPort, workerData } from "node:worker_threads";
import { Ledger } from "../dist/ledger.js";

const ledger = new Ledger(workerData.path);
const remaining = ledger.debit(workerData.token, workerData.usd);
parentPort.postMessage({ remaining: remaining === undefined ? null : remaining });
