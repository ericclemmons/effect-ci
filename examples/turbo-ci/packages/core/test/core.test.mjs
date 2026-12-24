import assert from "node:assert/strict"
import test from "node:test"
import { formatPrice, inventoryValue } from "@turbo-ci/core"

test("prices are in dollars", () => assert.equal(formatPrice(2400), "$24.00"))

test("the inventory is worth its stock", () =>
  assert.equal(inventoryValue([{ id: "cap", name: "Cap", priceCents: 1600, stock: 2 }]), 3200))
