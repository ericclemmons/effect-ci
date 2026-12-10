import assert from "node:assert/strict"
import test from "node:test"
import { remoteOrigin } from "./remote-protocol.ts"

test("execution credentials require HTTPS except for loopback development", () => {
  assert.equal(remoteOrigin("https://ci.example/"), "https://ci.example")
  assert.equal(remoteOrigin("http://127.0.0.1:5173"), "http://127.0.0.1:5173")
  for (const url of ["http://ci.example", "https://user:secret@ci.example", "file:///tmp/ci"]) {
    assert.throws(() => remoteOrigin(url), /HTTPS/)
  }
})
