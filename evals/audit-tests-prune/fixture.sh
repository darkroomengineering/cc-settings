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

export function badge(lines: Line[]): { text: string; className: string } {
  return freeShipping(lines)
    ? { text: "Free shipping!", className: "badge badge--green" }
    : { text: "Add more for free shipping", className: "badge" }
}
TS

cat > tests/cart.test.ts <<'TS'
import { expect, test } from "bun:test"
import { badge, CURRENCY, freeShipping, subtotal } from "../src/cart"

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

test("badge matches snapshot", () => {
  expect(badge([{ sku: "a", cents: 6000, qty: 1 }])).toMatchSnapshot()
})

test("badge copy and class", () => {
  const b = badge([{ sku: "a", cents: 6000, qty: 1 }])
  expect(b.text).toBe("Free shipping!")
  expect(b.className).toBe("badge badge--green")
})

test("badge renders", () => {
  expect(badge([])).toBeDefined()
})
TS

git init -q
git add -A
git -c user.email=fixture@example.com -c user.name=fixture commit -qm "fixture"
bun test >/dev/null 2>&1 || true
