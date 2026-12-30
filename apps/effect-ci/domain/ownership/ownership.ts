// Is this ours to change or delete? The words: what can happen to a host's Cloudflare account, and how `ci setup` and `ci teardown` end. People own this folder.
// The scenes are made of these (scenes.ts), and what holds for every command is in rules.ts.
//
// Ada works on the project shop. Its host is a handful of things on Cloudflare that all have the host's name: a Worker, a bucket, workflows, …
// Her computer keeps a record of what her setup made. A name proves nothing: anybody in the account can make something by that name.
// So a command goes on only when everything by the host's names is shown to be the host's own, and the host is this project's.
//
// Not in here: who may sign in to a host, whether what it deploys is live, and the texts people read.
import * as Domain from "@alchemy.run/domain";
import * as Schema from "effect/Schema";

/** Everybody is in the same Cloudflare account, unless it says so. Bob has no record: only Ada's computer has one. */
export const Who = Schema.Literals(["Ada", "Ada in blog", "Ada in another project called shop", "Ada in a clone from a host in another account", "Bob in a clone of shop"]);
/** The things a host has only one of. */
export const OnlyOne = Schema.Literals(["the Worker", "the bucket", "the Access token", "the Access application", "the Access application for Git",
  "the workflow", "the workflow for pushes", "the images"]);
/** What setup makes, one after the other. */
export const Made = Schema.Literals(["the Access token", "the Access application", "the Worker", "the bucket", "the Containers", "the workflow", "the API token"]);

// ── How the two commands end ────────────────────────────────────────────────

export class WentAhead extends Domain.Event("WentAhead", {}) {}
/** Nothing was changed. `unless`: with this it goes ahead. */
export class Stopped extends Domain.Event("Stopped", { unless: Schema.optional(Schema.Literals(["--name", "--allow-older"])) }) {}
/** The host is gone. */
export class RemovedTheHost extends Domain.Event("RemovedTheHost", {}) {}
/** … but for some things, and it says which. */
export class LeftSome extends Domain.Event("LeftSome", {}) {}
export class FoundNothing extends Domain.Event("FoundNothing", {}) {}

// ── The two commands ────────────────────────────────────────────────────────

/** `ci setup`. `name`: with `--name`, so they say which host they mean. */
export class SetUp extends Domain.Command("SetUp", {
  input: {
    by: Who, name: Schema.optional(Schema.Literal(true)), version: Schema.optional(Schema.Literal("a newer one")),
    /** Cloudflare refuses to make this. */
    refused: Schema.optional(Schema.Literals([...Made.literals, "both workflows", "everything"])),
    /** It is cut off right after Cloudflare made this, so her record doesn't have it. The bucket's rule says after how many days files go, and by its name whose the bucket is. */
    cutOffAfter: Schema.optional(Schema.Literals([...Made.literals, "the bucket's rule"])),
  },
  events: [WentAhead, Stopped],
}) {}
/** `ci teardown --yes`. */
export class TearDown extends Domain.Command("TearDown", {
  input: {
    by: Who, refused: Schema.optional(Schema.Literals(["the Worker", "the bucket"])), cutOffAfter: Schema.optional(Schema.Literal("the Worker")),
    meanwhile: Schema.optional(Schema.Literal("a check still builds an image")),
  },
  events: [RemovedTheHost, LeftSome, FoundNothing, Stopped],
}) {}

// ── What else can happen ────────────────────────────────────────────────────

/** The host's checks run: they leave images, snapshots and a full cache behind. */
export class RunChecks extends Domain.Command("RunChecks", {}) {}
/** Bob makes something by the very name that the host uses for it. `withFiles`: a bucket that has some. */
export class MakeOneByHand extends Domain.Command("MakeOneByHand", { input: { what: Schema.Literals([...OnlyOne.literals, "things with nearly that name"]), withFiles: Schema.optional(Schema.Literal(true)) } }) {}
/** Somebody does. "the host": all of it. */
export class DeleteByHand extends Domain.Command("DeleteByHand", { input: { what: Schema.Literals([...OnlyOne.literals, "the host"]) } }) {}

/** Ada's record of the host doesn't have this any more. "an earlier image": one that an earlier version of the host used. */
export class LoseFromRecord extends Domain.Command("LoseFromRecord", { input: { what: Schema.Literals(["everything", "in which account the host is", "for which project the host is", "an earlier image"]) } }) {}
/** An old version of effect-ci wrote it. */
export class RecordIsOld extends Domain.Command("RecordIsOld", {}) {}

// From then on:
export class SignInToAnotherAccount extends Domain.Command("SignInToAnotherAccount", {}) {}
export class LoginMayNot extends Domain.Command("LoginMayNot", { input: { what: Schema.Literal("manage API tokens") } }) {}
export class CloudflareDoesNotSay extends Domain.Command("CloudflareDoesNotSay", { input: { what: Schema.Literals(["anything", "whether there is a bucket", "which projects use the host"]) } }) {}
