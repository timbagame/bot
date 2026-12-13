import { expect, test } from "bun:test";
import { required } from "../src/utils/required";

test.each([[0], [""], [false], [Number.NaN], ["text"]])("gives back the value %p", (value) => {
  expect(required(value, "missing")).toBe(value);
});

test("gives back the same object", () => {
  const value = { id: 1 };

  expect(required(value, "missing")).toBe(value);
});

test.each([[null], [undefined]])("throws the given message for %p", (value) => {
  expect(() => required(value, "No user")).toThrow(new Error("No user"));
});
