import { attestDemoSyntax } from "@effect-ci/cloudflare/node-syntax-signer";
import console from "node:console";

console.log(JSON.stringify(await attestDemoSyntax(), null, 2));
