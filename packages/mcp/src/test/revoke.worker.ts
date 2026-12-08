import * as store from "@konductor/store";

await store.revokeAccessToken(process.argv[2]!, { revoked_by: "test" });
console.log("revoked");
