import { attestDemoTests } from "@effect-ci/cloudflare/demo-test-signer";
import console from "node:console";

console.log(JSON.stringify(await attestDemoTests(), null, 2));
