---- MODULE CiDeployPipeline ----
EXTENDS Naturals

VARIABLES deployApiRunning, deployWebRunning, apiQueued, cancelInProgress, installBeforeCopy

vars == <<deployApiRunning, deployWebRunning, apiQueued, cancelInProgress, installBeforeCopy>>

TypeOK ==
  /\ deployApiRunning \in BOOLEAN
  /\ deployWebRunning \in BOOLEAN
  /\ apiQueued \in BOOLEAN
  /\ cancelInProgress \in BOOLEAN
  /\ installBeforeCopy \in BOOLEAN

Init ==
  /\ deployApiRunning = FALSE
  /\ deployWebRunning = FALSE
  /\ apiQueued = FALSE
  /\ cancelInProgress = FALSE
  /\ installBeforeCopy = TRUE

StartApiDeploy ==
  /\ deployApiRunning = FALSE
  /\ apiQueued = FALSE
  /\ deployApiRunning' = TRUE
  /\ UNCHANGED <<deployWebRunning, apiQueued, cancelInProgress, installBeforeCopy>>

StartWebDeployConcurrently ==
  /\ deployWebRunning = FALSE
  /\ deployWebRunning' = TRUE
  /\ UNCHANGED <<deployApiRunning, apiQueued, cancelInProgress, installBeforeCopy>>

QueueSecondApiDeploy ==
  /\ deployApiRunning = TRUE
  /\ apiQueued = FALSE
  /\ cancelInProgress = FALSE
  /\ apiQueued' = TRUE
  /\ UNCHANGED <<deployApiRunning, deployWebRunning, cancelInProgress, installBeforeCopy>>

FinishApiDeploy ==
  /\ deployApiRunning = TRUE
  /\ deployApiRunning' = FALSE
  /\ UNCHANGED <<deployWebRunning, apiQueued, cancelInProgress, installBeforeCopy>>

FinishWebDeploy ==
  /\ deployWebRunning = TRUE
  /\ deployWebRunning' = FALSE
  /\ UNCHANGED <<deployApiRunning, apiQueued, cancelInProgress, installBeforeCopy>>

DrainQueuedApi ==
  /\ deployApiRunning = FALSE
  /\ apiQueued = TRUE
  /\ apiQueued' = FALSE
  /\ deployApiRunning' = TRUE
  /\ UNCHANGED <<deployWebRunning, cancelInProgress, installBeforeCopy>>

Done ==
  /\ UNCHANGED vars

ProgressAction ==
  \/ StartApiDeploy
  \/ StartWebDeployConcurrently
  \/ FinishApiDeploy
  \/ FinishWebDeploy
  \/ DrainQueuedApi

Next ==
  \/ ProgressAction
  \/ QueueSecondApiDeploy
  \/ Done

Spec ==
  Init /\ [][Next]_vars /\ WF_vars(FinishApiDeploy) /\ WF_vars(DrainQueuedApi)

NonCancellingPerServiceAndLayerOrder ==
  /\ cancelInProgress = FALSE
  /\ installBeforeCopy = TRUE

EventuallyDrains == [](apiQueued => <>(apiQueued = FALSE))

====
