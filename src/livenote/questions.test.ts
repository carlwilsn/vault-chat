import { expect, test } from "vitest";
import { answersFile, GATE, judge, opens, parseAsk, readAnswers, readNumber, sameFormula } from "./questions";
test("numbers and formulas as people type them", () => {
  expect([".61", "2.7x", "1/4", "about 12", "−0.2", "802 patients", "twelve"].map(readNumber)).toEqual([0.61, 2.7, 0.25, 12, -0.2, 802, null]);
  const term = "y*eta - exp(eta)";
  for (const s of ["yη − e^η", "y log(λ) - λ", "y(beta + M u + E v) - e^(beta+Mu+Ev)", "y ln λ_r - λ_r", "-exp(eta) + eta*y", "y\\eta - e^{\\eta}", "y_r η_r − λ_r − 3"]) expect([s, sameFormula(s, term, ["y"])]).toEqual([s, true]);
  for (const s of ["y*eta - eta", "eta - exp(eta)", "y - lambda", "y +", "yη − e^η + u"]) expect([s, sameFormula(s, term, ["y"])]).toEqual([s, false]);
  expect([sameFormula("(y-λ)u", "u*(y - exp(eta))"), sameFormula("yu - λ", "(y-λ)u")]).toEqual([true, false]);
});
test("a question in plain markdown, its slips, and what an answer opens", () => {
  const q = parseAsk("y9", "What is $y_9$?\nCount from 1.\nnumber: 12\nif 7: That is row 33.\nif 60..80: All seven days.\nelse: Look again.\nright: Yes.\nidea: what one row is");
  expect([q.text, q.kind, q.idea]).toEqual(["What is $y_9$?\nCount from 1.", "number", "what one row is"]);
  expect(["12", "7", "71", "3"].map((s) => (judge(q, s) as { say: string }).say)).toEqual(["Yes.", "That is row 33.", "All seven days.", "Look again."]);
  expect(judge(q, "dunno")).toHaveProperty("unread");
  const p = parseAsk("p", "Which?\n- a => no: that\nis wrong\n* b => yes");
  expect([p.kind, p.options.length, p.options[0]!.say, (judge(p, "b") as { right: boolean }).right]).toEqual(["pick", 2, "no: that\nis wrong", true]);
  const a = readAnswers('{"y9":{"shown":true,"answer":"12"},"p":{"shown":false},"x":3}')!;
  expect(["y9", "y9:right", "y9:wrong", "p:wrong and y9", "z", "y9:wrong or p", "z or p:right"].map((w) => opens(w, a))).toEqual([true, true, false, true, false, true, false]);
  expect([readAnswers("{oops"), GATE.exec("<!-- open after y9:wrong and p -->")?.[1], GATE.test("<!-- open -->"), GATE.test("<!-- opened -->")]).toEqual([null, "y9:wrong and p", true, false]);
  expect(answersFile("/v/Case 1/A, b.md", "x\n<!-- answers in What Carl has shown.json -->\n")).toBe("/v/Case 1/What Carl has shown.json");
  expect([readNumber("M = 0.97"), readNumber("= about 3"), sameFormula("β = log(S/K)", "log(S/K)"), sameFormula("λu²", "lambda*u^2"), sameFormula("log(S)/K", "log(S/K)")]).toEqual([0.97, 3, true, true, false]);
});
