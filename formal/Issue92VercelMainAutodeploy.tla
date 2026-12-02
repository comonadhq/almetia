---- MODULE Issue92VercelMainAutodeploy ----
EXTENDS Naturals

Branches == {"main", "pr"}
Phases == {"pushed", "schema_ok", "api_ok", "prod_deployed", "preview_deployed", "blocked"}

VARIABLES
  branch,
  mainAutoDeployDisabled,
  schemaApplied,
  apiDeployed,
  phase

vars == <<branch, mainAutoDeployDisabled, schemaApplied, apiDeployed, phase>>

Init ==
  /\ branch \in Branches
  /\ mainAutoDeployDisabled = TRUE
  /\ schemaApplied \in BOOLEAN
  /\ apiDeployed = FALSE
  /\ phase = "pushed"

VercelGitPreviewDeploy ==
  /\ branch = "pr"
  /\ phase = "pushed"
  /\ phase' = "preview_deployed"
  /\ UNCHANGED <<branch, mainAutoDeployDisabled, schemaApplied, apiDeployed>>

VercelGitMainBypass ==
  /\ branch = "main"
  /\ phase = "pushed"
  /\ mainAutoDeployDisabled = FALSE
  /\ phase' = "prod_deployed"
  /\ UNCHANGED <<branch, mainAutoDeployDisabled, schemaApplied, apiDeployed>>

PreflightSchemaPass ==
  /\ branch = "main"
  /\ phase = "pushed"
  /\ mainAutoDeployDisabled = TRUE
  /\ schemaApplied = TRUE
  /\ phase' = "schema_ok"
  /\ UNCHANGED <<branch, mainAutoDeployDisabled, schemaApplied, apiDeployed>>

PreflightSchemaBlock ==
  /\ branch = "main"
  /\ phase = "pushed"
  /\ mainAutoDeployDisabled = TRUE
  /\ schemaApplied = FALSE
  /\ phase' = "blocked"
  /\ UNCHANGED <<branch, mainAutoDeployDisabled, schemaApplied, apiDeployed>>

DeployApi ==
  /\ branch = "main"
  /\ phase = "schema_ok"
  /\ apiDeployed' = TRUE
  /\ phase' = "api_ok"
  /\ UNCHANGED <<branch, mainAutoDeployDisabled, schemaApplied>>

DeployProdApp ==
  /\ branch = "main"
  /\ phase = "api_ok"
  /\ phase' = "prod_deployed"
  /\ UNCHANGED <<branch, mainAutoDeployDisabled, schemaApplied, apiDeployed>>

Done ==
  /\ phase \in {"prod_deployed", "preview_deployed", "blocked"}
  /\ UNCHANGED vars

Next ==
  \/ VercelGitPreviewDeploy
  \/ VercelGitMainBypass
  \/ PreflightSchemaPass
  \/ PreflightSchemaBlock
  \/ DeployApi
  \/ DeployProdApp
  \/ Done

ProgressAction ==
  \/ VercelGitPreviewDeploy
  \/ VercelGitMainBypass
  \/ PreflightSchemaPass
  \/ PreflightSchemaBlock
  \/ DeployApi
  \/ DeployProdApp

Spec ==
  /\ Init
  /\ [][Next]_vars
  /\ WF_vars(ProgressAction)

TypeOK ==
  /\ branch \in Branches
  /\ mainAutoDeployDisabled \in BOOLEAN
  /\ schemaApplied \in BOOLEAN
  /\ apiDeployed \in BOOLEAN
  /\ phase \in Phases

NoProdDeployWithoutSchemaAndApi ==
  (phase = "prod_deployed") => (schemaApplied /\ apiDeployed)

PrBranchesReachPreview ==
  (branch = "pr" /\ phase \in {"prod_deployed", "preview_deployed", "blocked"}) => (phase = "preview_deployed")

EventuallySettled ==
  <>[] (phase \in {"prod_deployed", "preview_deployed", "blocked"})

====
