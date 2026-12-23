import { expect, test } from "vitest";
import { format } from "./format";
test("a number in a sentence reads as Python would write it", () => {
  expect([format(8.3333, ".2f"), format(1234567.891, ",.0f"), format(0.1234, ".1%"), format(-0.188, ".2f"), format(0.00000000000041, ".1e"), format(8.3333333333), format(2), format("fly"), format(3.2, "+.1f")]).toEqual(["8.33", "1,234,568", "12.3%", "−0.19", "4.1e−13".replace("−", "-"), "8.33333", "2", "fly", "+3.2"]);
});
