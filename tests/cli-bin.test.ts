import { describe, expect, it } from "bun:test";
import { z } from "zod";

const packageSchema = z.object({
  private: z.never().optional(),
  description: z.string().min(1),
  bin: z.object({
    "pre-commit-ai-review": z.literal("./src/index.ts"),
  }),
  scripts: z.object({
    prepare: z.never().optional(),
  }),
  files: z.array(z.string()).refine((files) => files.includes("src/")),
  keywords: z.array(z.string()).refine((keywords) => keywords.includes("pre-commit")),
  engines: z.object({
    bun: z.string().min(1),
  }),
});

describe("cli binary packaging", () => {
  it("exposes pre-commit-ai-review as a Bun executable", async () => {
    const packageJson = await Bun.file("package.json").json();
    const parsedPackage = packageSchema.parse(packageJson);
    const entrypoint = await Bun.file(parsedPackage.bin["pre-commit-ai-review"]).text();

    expect(entrypoint.startsWith("#!/usr/bin/env bun\n")).toBe(true);
  });
});
