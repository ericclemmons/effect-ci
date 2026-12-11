import { attestDemoTests } from "@effect-ci/cloudflare/demo-test-signer";

console.log(JSON.stringify(await attestDemoTests(), null, 2));
