import { writeSync } from "node:fs";

export type Leg = { name: string; command: string };
export type Outcome =
  | { kind: "pass" }
  | { kind: "exit"; code: number }
  | { kind: "signal"; signal: string };
export type Result = {
  leg: Leg;
  outcome: Outcome | { kind: "skip" };
  seconds: number;
};

const USAGE = 'usage: bun tooling/gates.ts [--parallel] "<name>=<command>" ...';

export function parseParallelFlag(args: readonly string[]): {
  readonly parallel: boolean;
  readonly rest: readonly string[];
} {
  if (args[0] === "--parallel") {
    return { parallel: true, rest: args.slice(1) };
  }
  return { parallel: false, rest: args };
}

export function parseLegs(
  args: readonly string[],
): { legs: Leg[] } | { error: string } {
  if (args.length === 0) return { error: "no leg given" };
  const legs: Leg[] = [];
  for (const [at, arg] of args.entries()) {
    const split = arg.indexOf("=");
    const where = `argument ${at + 1} ${JSON.stringify(arg)}`;
    if (split === -1) return { error: `${where} has no "="` };
    const name = arg.slice(0, split);
    const command = arg.slice(split + 1);
    if (name === "") return { error: `${where} has an empty name` };
    if (name.startsWith("-")) return { error: `${where} is a flag, not a leg` };
    if (command.trim() === "")
      return { error: `${where} has an empty command` };
    if (legs.some((leg) => leg.name === name)) {
      return { error: `${where} repeats the name "${name}"` };
    }
    legs.push({ name, command });
  }
  return { legs };
}

function print(text: string): void {
  writeSync(1, `${text}\n`);
}

export function formatLine({ leg, outcome, seconds }: Result): string {
  const time = `(${seconds.toFixed(2)} s)`;
  switch (outcome.kind) {
    case "pass":
      return `PASS ${leg.name} ${time}`;
    case "exit":
      return `FAIL ${leg.name}: exit ${outcome.code} ${time}`;
    case "signal":
      return `FAIL ${leg.name}: killed by ${outcome.signal} ${time}`;
    case "skip":
      return `SKIP ${leg.name}: not run, an earlier leg was killed ${time}`;
    default: {
      const exhaustive: never = outcome;
      return exhaustive;
    }
  }
}

async function runLeg(command: string): Promise<Outcome> {
  const child = Bun.spawn(["bash", "-c", command], {
    stdio: ["inherit", "inherit", "inherit"],
  });
  const code = await child.exited;
  if (child.signalCode !== null)
    return { kind: "signal", signal: String(child.signalCode) };
  return code === 0 ? { kind: "pass" } : { kind: "exit", code };
}

async function runLegBuffered(leg: Leg): Promise<{
  readonly result: Result;
  readonly output: string;
}> {
  const started = performance.now();
  const child = Bun.spawn(["bash", "-c", leg.command], {
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  const outcome: Outcome =
    child.signalCode !== null
      ? { kind: "signal", signal: String(child.signalCode) }
      : code === 0
        ? { kind: "pass" }
        : { kind: "exit", code };
  const result: Result = {
    leg,
    outcome,
    seconds: (performance.now() - started) / 1000,
  };
  return { result, output: `${stdout}${stderr}` };
}

async function main(args: readonly string[]): Promise<number> {
  const { parallel, rest } = parseParallelFlag(args);
  const parsed = parseLegs(rest);
  if ("error" in parsed) {
    writeSync(2, `gates: ${parsed.error}\n${USAGE}\n`);
    return 2;
  }
  const results: Result[] = [];
  if (parallel) {
    const runs = await Promise.all(
      parsed.legs.map((leg) => runLegBuffered(leg)),
    );
    for (const run of runs) {
      print(`--- ${run.result.leg.name}: ${run.result.leg.command}`);
      if (run.output.length > 0) {
        writeSync(
          1,
          run.output.endsWith("\n") ? run.output : `${run.output}\n`,
        );
      }
      print(formatLine(run.result));
      results.push(run.result);
    }
  } else {
    let killed = false;
    for (const leg of parsed.legs) {
      if (killed) {
        const skipped: Result = { leg, outcome: { kind: "skip" }, seconds: 0 };
        results.push(skipped);
        print(formatLine(skipped));
        continue;
      }
      print(`--- ${leg.name}: ${leg.command}`);
      const started = performance.now();
      const outcome = await runLeg(leg.command);
      const result: Result = {
        leg,
        outcome,
        seconds: (performance.now() - started) / 1000,
      };
      results.push(result);
      print(formatLine(result));
      killed = outcome.kind === "signal";
    }
  }
  const count = (kind: Result["outcome"]["kind"]): number =>
    results.filter((result) => result.outcome.kind === kind).length;
  const failed = count("exit") + count("signal");
  print(
    `=== gates: ${count("pass")} PASS, ${failed} FAIL, ${count("skip")} SKIP`,
  );
  for (const result of results) print(formatLine(result));
  return failed === 0 ? 0 : 1;
}

if (import.meta.main) {
  process.exit(await main(Bun.argv.slice(2)));
}
