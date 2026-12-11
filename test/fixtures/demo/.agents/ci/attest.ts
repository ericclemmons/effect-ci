import { attestDemoSyntax } from "@effect-ci/cloudflare/node-syntax-signer";

console.log(JSON.stringify(await attestDemoSyntax(), null, 2));
