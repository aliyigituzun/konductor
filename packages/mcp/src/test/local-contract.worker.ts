import { LocalBackend } from "../backend-local.js";
import { EMPTY_RUN_CONTEXT } from "../run-context.js";
import { runBackendContract } from "./contract.js";

const [repo, projectId, token] = process.argv.slice(2) as [string, string, string];
const backend = await LocalBackend.open({ cwd: repo, projectId, token, requestedRun: EMPTY_RUN_CONTEXT });
console.log(JSON.stringify(await runBackendContract(backend, projectId)));
