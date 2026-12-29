// How a change gets onto main: scenes. `when` somebody does something, `then` this follows, in this order.
// Anything else that happens is not the scene's business: the rules in landing.ts hold all the time anyway.
import { Story } from "@alchemy.run/domain/Story";
import { scene } from "../../models/landing-typed/contract.ts";
import { Deployed, FinishChecks, Landed, Main, PushToMain, Refused } from "./landing.ts";

const { when, then } = Story, main = Main.ref("main");
const [login, search, prices] = ["login", "search", "prices"];

export const scenes = [
  scene("A change that passes lands, and is deployed",
    when(new PushToMain({ change: login })),
    when(new FinishChecks({ change: login, result: "passed" })),
    then(main, new Landed({ change: login }), new Deployed({ change: login })),
  ),
  scene("A good change behind a broken one still lands",
    when(new PushToMain({ change: login })),
    when(new PushToMain({ change: search })),
    when(new FinishChecks({ change: login, result: "failed" })),
    then(main, new Refused({ change: login })),
    when(new FinishChecks({ change: search, result: "passed" })),
    then(main, new Landed({ change: search })),
  ),
  scene("Changes land in the order they came, whichever passes first",
    when(new PushToMain({ change: login })),
    when(new PushToMain({ change: search })),
    when(new PushToMain({ change: prices })),
    when(new FinishChecks({ change: prices, result: "passed" })),
    when(new FinishChecks({ change: search, result: "passed" })),
    when(new FinishChecks({ change: login, result: "passed" })),
    then(main, new Landed({ change: login }), new Landed({ change: search }), new Landed({ change: prices })),
  ),
];
