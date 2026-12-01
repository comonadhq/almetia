# Duration-balanced test sharding contract

- [criterion:CI-SHARD-BALANCE] Test files are assigned longest-first to the lightest shard using a committed timings file with size fallback (`bytes * 0.05`), and no single split UI spec accounts for more than 35% of total UI suite duration.
- [criterion:CI-SHARD-COVERAGE] Every shard runs against its own throwaway database or service stack, a verification job confirms every test file ran with zero missing or duplicate files, and default-branch runs merge running-average timings (`(old + measured) / 2`).
