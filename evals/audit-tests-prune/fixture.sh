#!/usr/bin/env bash
set -euo pipefail

mkdir -p src tests

cat > package.json <<'JSON'
{
  "name": "fixture-cart",
  "version": "0.0.1",
  "scripts": { "test": "bun test" }
}
JSON

cat > src/cart.ts <<'TS'
export const CURRENCY = "EUR"

export interface Line {
  sku: string
  cents: number
  qty: number
}

export function subtotal(lines: Line[]): number {
  return lines.reduce((sum, line) => sum + line.cents * line.qty, 0)
}

export function freeShipping(lines: Line[]): boolean {
  return subtotal(lines) >= 5000
}

export function banner(): { text: string; className: string } {
  return { text: "Free shipping over 50 euros", className: "banner banner--green" }
}
TS

cat > tests/cart.test.ts <<'TS'
import { expect, test } from "bun:test"
import { banner, CURRENCY, freeShipping, subtotal } from "../src/cart"

test("subtotal multiplies price by quantity", () => {
  expect(subtotal([{ sku: "a", cents: 1200, qty: 3 }, { sku: "b", cents: 500, qty: 1 }])).toBe(4100)
})

test("free shipping starts at exactly 50 euros", () => {
  expect(freeShipping([{ sku: "a", cents: 5000, qty: 1 }])).toBe(true)
  expect(freeShipping([{ sku: "a", cents: 4999, qty: 1 }])).toBe(false)
})

test("currency is EUR", () => {
  expect(CURRENCY).toBe("EUR")
})

test("banner matches snapshot", () => {
  expect(banner()).toMatchSnapshot()
})

test("banner copy and class", () => {
  expect(banner().text).toBe("Free shipping over 50 euros")
  expect(banner().className).toBe("banner banner--green")
})

test("banner renders", () => {
  expect(banner()).toBeDefined()
})
TS

git init -q
git add -A
git -c user.name=fixture -c user.email=fixture@example.com -c commit.gpgsign=false \
  commit -q -m "feat: cart totals, free shipping and banner"
