import { z } from "zod";

export const RawSignalScoreSchema = z
  .union([z.number(), z.string(), z.null()])
  .transform((value) => {
    if (value === null) return null;
    if (typeof value === "string" && value.trim().length === 0) return null;
    const parsed = typeof value === "number" ? value : Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  });
