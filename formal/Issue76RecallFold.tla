---- MODULE Issue76RecallFold ----

Results == {"pending", "pass", "fail"}
Destinations == {"pending", "artifact", "main"}

VARIABLES foldCorrect, sharedRunnerSlow, medianExceedsBudget,
          sharedResult, benchmarkResult, timingsDestination

vars == <<foldCorrect, sharedRunnerSlow, medianExceedsBudget,
          sharedResult, benchmarkResult, timingsDestination>>

Init ==
  /\ foldCorrect \in BOOLEAN
  /\ sharedRunnerSlow \in BOOLEAN
  /\ medianExceedsBudget \in BOOLEAN
  /\ sharedResult = "pending"
  /\ benchmarkResult = "pending"
  /\ timingsDestination = "pending"

RunSharedTest ==
  /\ sharedResult = "pending"
  /\ sharedResult' = IF foldCorrect THEN "pass" ELSE "fail"
  /\ UNCHANGED <<foldCorrect, sharedRunnerSlow, medianExceedsBudget,
                 benchmarkResult, timingsDestination>>

RunBenchmark ==
  /\ benchmarkResult = "pending"
  /\ benchmarkResult' = IF medianExceedsBudget THEN "fail" ELSE "pass"
  /\ UNCHANGED <<foldCorrect, sharedRunnerSlow, medianExceedsBudget,
                 sharedResult, timingsDestination>>

PublishTimings ==
  /\ timingsDestination = "pending"
  /\ timingsDestination' = "artifact"
  /\ UNCHANGED <<foldCorrect, sharedRunnerSlow, medianExceedsBudget,
                 sharedResult, benchmarkResult>>

Complete == sharedResult # "pending" /\ benchmarkResult # "pending" /\ timingsDestination # "pending"
Done == Complete /\ UNCHANGED vars

Next == RunSharedTest \/ RunBenchmark \/ PublishTimings \/ Done

Spec ==
  /\ Init
  /\ [][Next]_vars
  /\ WF_vars(RunSharedTest)
  /\ WF_vars(RunBenchmark)
  /\ WF_vars(PublishTimings)

TypeOK ==
  /\ foldCorrect \in BOOLEAN
  /\ sharedRunnerSlow \in BOOLEAN
  /\ medianExceedsBudget \in BOOLEAN
  /\ sharedResult \in Results
  /\ benchmarkResult \in Results
  /\ timingsDestination \in Destinations

SharedTestChecksCorrectness ==
  sharedResult # "pending" => ((sharedResult = "pass") <=> foldCorrect)

BenchmarkChecksMedian ==
  benchmarkResult # "pending" => ((benchmarkResult = "fail") <=> medianExceedsBudget)

TimingsPublishToArtifact ==
  timingsDestination # "pending" => timingsDestination = "artifact"

EventuallyComplete == <>Complete

====
