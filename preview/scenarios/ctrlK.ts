// Ctrl+K in a note and in a code file: the scripted model's edits (ProposeEdit calls, resolved against the open file by
// the box's own code) and answers. Select what the ask names, press Ctrl+K, type it, Enter.
import type { Script, Step } from "../runtime/llm";

export const CASE_NOTE = "notes/Case 1 notes.md";
export const CASE_CODE = "code/fit.py";

const X = "why poisson: ppl show up on their own, one at a time, and knowing one person came in at 2:05 tells u basically nothing about whether the next one shows up at 2:06 or 2:40. the only catch is stuff like a bus crash where a bunch come at once";
const TABLE = (night: string, total = "") => `| shift | hrs | pts | per hr |
| --- | --- | --- | --- |
| day | 56 | 610 | 10.89 |
| evening | 56 | 550 | 9.82 |
| night | 56 | 240 | ${night} |
${total}`;
const EQ = (d: string) => `$$\n\\hat\\lambda = \\frac{1}{${d}}\\sum_{i=1}^{n} x_i\n$$`;

export const caseNote = `# case 1 notes

arrivals per hr are poisson w rate λ, so mean = var = λ

${X}

data: 168 hrs, 1400 pts total → 8.33 per hr

${TABLE("4.92")}
## part b

MLE is just the avg of the counts

${EQ("n - 1")}

variance of λ̂ is n/λ

\`\`\`r
lh <- mean(total)
n <- length(total)
\`\`\`

## part c

for big n λ̂ is about normal so can use ±1.96 std errors

\`\`\`r
lh + c(-1, 1) * 1.96 * sqrt(lh / n)
\`\`\`

gives 7.90 to 8.77

## still to check

- the rate isnt really constant. nights are way slower
- pts w severity 2 might follow a diff pattern too
- ask prof about the missing hr on day 5
`;

const clean = `# Case 1: ER arrivals

Arrivals per hour are **Poisson** with rate λ, so the mean and the variance are both λ.

**Why Poisson:** patients arrive independently, one at a time, so an arrival at 2:05 says nothing about when the next one comes. The exception is an event like a bus crash, when many arrive at once.

**Data:** 168 hours and 1,400 patients in total, or 8.33 per hour.

${TABLE("4.92")}
## Part (b): the estimate

The MLE is the average of the counts:

${EQ("n - 1")}

The variance of λ̂ is n/λ.

\`\`\`r
lh <- mean(total)
n <- length(total)
\`\`\`

## Part (c): the interval

For large n, λ̂ is approximately normal, so the 95% interval is ±1.96 standard errors.

\`\`\`r
lh + c(-1, 1) * 1.96 * sqrt(lh / n)
\`\`\`

This gives **7.90 to 8.77**.

## Still to check

- The rate isn’t constant: nights are much slower.
- Patients with severity 2 may follow a different pattern.
- Ask the professor about the missing hour on day 5.
`;

export const caseCode = `import numpy as np

def fit(counts):
    n = len(counts)
    rate = sum(counts) / (n - 1)
    return rate

def interval(rate, n):
    half = 1.96 * np.sqrt(rate / n)
    return rate - half, rate + half
`;

export const WEEK_NOTE = "notes/Week plan.md";
const BOARD = `![board](data:image/svg+xml,${encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" width="300" height="90"><rect width="300" height="90" fill="#cfd8dc"/></svg>')})`;
const DUE = ["Reflection paper", "Peer review", "Team slides", "Poster"];
export const weekNote = `# Week plan

${BOARD}

Everything is due Nov 30.

${DUE.map((d) => `- ${d}\n`).join("")}- Budget sheet

The mean is $\\bar x = \\sum x_i$ for each shift.

## Later

- ask Sam about the room
- return the library books
`;
const week = `# Week plan

Everything is due by Dec 2.

## This week

- Budget sheet (Nov 30)
${DUE.map((d) => `- ${d} (Dec 2)\n`).join("")}
The mean is $\\bar x = \\frac{1}{n}\\sum x_i$ for each shift.

## Later

- Ask Sam about the room
- Return the library books
`;

// One line that becomes several, lists, a paragraph cut in two, a table row: what of it is tinted (his note of 12-28).
export const RATES_NOTE = "notes/Case 1 student.md";
const RATE = "We want an arrival rate that has its own baseline for each severity, changes over the hours of the day, and has two peaks, one at 8:00 and one at 19:00.";
const RATE_LIST = "We want an arrival rate that:\n- has its own baseline for each severity\n- changes over the hours of the day\n- has two peaks, one at 8:00 and one at 19:00";
const TWO = ["The rate goes up in the morning.", "It goes down at night, and nobody at the hospital knows why it does."];
const STEPS = ["Write the log-likelihood.", "Find the score.", "Find the Fisher information."];
export const ratesNote = `# Case 1

Candace tells us that the morning rush peaks around 8:00.

${RATE}

Many equations have this shape. The shapes $u(t)$ and $v(t)$ are known.

${TWO.join(" ")}

1. ${STEPS[0]}
2. ${STEPS[1]}
3. ${STEPS[2]}

| shift | pts | hrs |
| --- | --- | --- |
| day | 56 | 10 |
| night | 56 | 24 |

The mean is five.

The end of it.
`;

const edit = (args: Record<string, unknown>) => ({ name: "ProposeEdit", args });
const ask = (words: string, step: Step): Script => ({ id: `ctrl-k: ${words}`, match: new RegExp(`(^|INSTRUCTION:\\n)${words.replace(/[?().]/g, "\\$&")}(\\n|$)`, "i"), steps: [step] });
const edits = (words: string, ...calls: Record<string, unknown>[]): Script => ask(words, { text: "Done.", tools: calls.map(edit) });
const replace = (oldText: string, newText: string) => ({ action: "replace", oldText, newText });

export const ctrlKScripts: Script[] = [
  edits("fix this", replace("n/λ", "λ/n")),
  edits("write patients instead of pts", replace("1400 pts total", "1400 patients total"), replace("- pts w severity 2", "- patients w severity 2")),
  edits("clean this up", { action: "replace", startLine: 1, endLine: caseNote.split("\n").length - 1, newText: clean }),
  edits("check the numbers, add a total row", replace("| night | 56 | 240 | 4.92 |\n", "| night | 56 | 240 | 4.29 |\n| total | 168 | 1400 | 8.33 |\n")),
  edits("should this be n?", replace("\\frac{1}{n - 1}", "\\frac{1}{n}")),
  edits("use qnorm for the 1.96", replace("* 1.96 *", "* qnorm(0.975) *")),
  edits("delete this", { action: "delete", oldText: "- ask prof about the missing hr on day 5\n" }),
  edits("cut the filler words", replace("the rate isnt really constant. nights are way slower", "the rate isnt constant. nights are slower")),
  edits("make this less wordy", replace("and knowing one person came in at 2:05 tells u basically nothing about whether the next one shows up at 2:06 or 2:40.", "so one arrival at 2:05 says nothing about when the next one comes.")),
  edits("add the qnorm version", { action: "insert", newText: "\n```r\nqnorm(c(0.025, 0.975), mean = lh, sd = sqrt(lh / n))\n```\n" }),
  edits(
    "spell out what this means",
    replace(
      "arrivals per hr are poisson w rate λ, so mean = var = λ",
      "arrivals per hr are poisson w rate λ. that means three things. first, the count in any hour is a random number whose average is λ, so with λ = 8.33 most hours land somewhere between 3 and 14 patients. second, the variance equals the mean, so the typical spread is √8.33, or about 2.9 patients, and a day with way more spread than that is a sign the model is off. third, separate hours are independent, so a slammed hour at 6pm says nothing about 7pm once u know λ.",
    ),
  ),
  // In the week plan: touching changes with something he must know; the whole note, by his own words; a formula in a line.
  edits("add the due dates", ...DUE.map((d) => ({ ...replace(`- ${d}`, `- ${d} (Dec 2)`), tell: "Four of the five are due Dec 2, not Nov 30." }))),
  edits("organize this file", { action: "replace", startLine: 1, endLine: weekNote.split("\n").length - 1, newText: week, wider: "organize this file" }),
  edits("correct the latex", replace("$\\bar x = \\sum x_i$", "$\\bar x = \\frac{1}{n}\\sum x_i$")),
  edits("most urgent first", replace(`${DUE.map((d) => `- ${d}\n`).join("")}- Budget sheet\n`, `**Nov 30**\n\n- Budget sheet\n\n**Dec 2**\n\n${[...DUE].reverse().map((d) => `- ${d}\n`).join("")}`)),
  edits("bullet it out please", replace(RATE, RATE_LIST)),
  edits("two paragraphs", replace(TWO.join(" "), TWO.join("\n\n"))),
  edits("a step before these", replace(`1. ${STEPS[0]}\n2. ${STEPS[1]}\n3. ${STEPS[2]}`, ["Load the data.", ...STEPS].map((l, i) => `${i + 1}. ${l}`).join("\n"))),
  edits("add the evening", replace("| day | 56 | 10 |\n", "| day | 56 | 10 |\n| evening | 56 | 24 |\n")),
  edits("say the variance too", replace("The mean is five.", "The mean is five. The variance is five as well, so the two match.")),
  edits("fix both ends", { ...replace("Candace tells us", "Candace told us"), wider: "both ends" }, { ...replace("The end of it.", "The end."), wider: "both ends" }),
  ask("what is this formula?", { text: "The **sample mean**, once you divide by $n$:\n\n$$\\bar x = \\frac{1}{n}\\sum_{i=1}^{n} x_i$$\n\n- $x_i$ is one count\n- $n$ is how many there are\n\nIn R it is `mean(x)`:\n\n```r\nsum(x) / length(x)\n```" }),
  edits("use the MLE", replace("    rate = sum(counts) / (n - 1)\n", "    rate = np.mean(counts)  # the MLE\n"), replace("1.96 *", "norm.ppf(0.975) *")),
  ask("why divide by n?", { text: "Each hourly count has variance λ. Averaging n of them divides it by n, so the variance of λ̂ is λ/n." }),
  ask("is poisson really ok here?", {
    text: `Mostly, for a first pass. Poisson needs three things: patients come one at a time, they come independently, and the rate stays the same.

One at a time is fine. Two people walking in at the same second is rare, and a family counts as one arrival if only one of them is the patient.

Independent is mostly fine. Your bus crash is the real exception: one event brings many patients, so counts bunch up and the variance goes above the mean.

The constant rate is the weak one, and your own table shows it. Day runs at 10.89 per hour and night at 4.29, so one λ = 8.33 is too low for days and nearly double the truth for nights.

What to do: keep one λ for the case, since that is what it asks, and say this in a sentence. If you want to go further, fit one λ per shift.

A quick check is to compare the variance of the 168 hourly counts with their mean. If it is close to 8.33 you are fine. If it is much bigger, the shifts are why.`,
  }),
];
