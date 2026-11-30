----------------------------- MODULE B06Highlights -----------------------------
EXTENDS Integers, FiniteSets

CONSTANTS Highlights, Documents, MaxSteps

VARIABLES docAlive, hlOrigin, hlDoc, hlProv, hlHash, hlConvertedFrom, hlCreated, stepCount

vars == <<docAlive, hlOrigin, hlDoc, hlProv, hlHash, hlConvertedFrom, hlCreated, stepCount>>

Init ==
  /\ docAlive = [d \in Documents |-> TRUE]
  /\ hlOrigin = [h \in Highlights |-> "none"]
  /\ hlDoc = [h \in Highlights |-> "none"]
  /\ hlProv = [h \in Highlights |-> "none"]
  /\ hlHash = [h \in Highlights |-> "t1"]
  /\ hlConvertedFrom = [h \in Highlights |-> "none"]
  /\ hlCreated = [h \in Highlights |-> FALSE]
  /\ stepCount = 0

CreateDocHighlight(h, d) ==
  /\ stepCount < MaxSteps
  /\ docAlive[d]
  /\ hlOrigin[h] = "none"
  /\ hlOrigin' = [hlOrigin EXCEPT ![h] = "doc"]
  /\ hlDoc' = [hlDoc EXCEPT ![h] = d]
  /\ hlProv' = [hlProv EXCEPT ![h] = "none"]
  /\ hlConvertedFrom' = [hlConvertedFrom EXCEPT ![h] = "none"]
  /\ hlCreated' = [hlCreated EXCEPT ![h] = TRUE]
  /\ stepCount' = stepCount + 1
  /\ UNCHANGED <<docAlive, hlHash>>

CreateDirectStandalone(h) ==
  /\ stepCount < MaxSteps
  /\ hlOrigin[h] = "none"
  /\ ~\E k \in Highlights : hlOrigin[k] = "direct" /\ hlHash[k] = hlHash[h]
  /\ hlOrigin' = [hlOrigin EXCEPT ![h] = "direct"]
  /\ hlDoc' = [hlDoc EXCEPT ![h] = "none"]
  /\ hlProv' = [hlProv EXCEPT ![h] = "unverified"]
  /\ hlConvertedFrom' = [hlConvertedFrom EXCEPT ![h] = "none"]
  /\ hlCreated' = [hlCreated EXCEPT ![h] = TRUE]
  /\ stepCount' = stepCount + 1
  /\ UNCHANGED <<docAlive, hlHash>>

RejectDuplicateStandalone(h) ==
  /\ stepCount < MaxSteps
  /\ hlOrigin[h] = "none"
  /\ \E k \in Highlights : hlOrigin[k] = "direct" /\ hlHash[k] = hlHash[h]
  /\ stepCount' = stepCount + 1
  /\ UNCHANGED <<docAlive, hlOrigin, hlDoc, hlProv, hlHash, hlConvertedFrom, hlCreated>>

DeleteDocumentConvert(d) ==
  /\ stepCount < MaxSteps
  /\ docAlive[d]
  /\ docAlive' = [docAlive EXCEPT ![d] = FALSE]
  /\ hlOrigin' = [h \in Highlights |-> IF hlOrigin[h] = "doc" /\ hlDoc[h] = d THEN "converted" ELSE hlOrigin[h]]
  /\ hlDoc' = [h \in Highlights |-> IF hlOrigin[h] = "doc" /\ hlDoc[h] = d THEN "none" ELSE hlDoc[h]]
  /\ hlProv' = [h \in Highlights |-> IF hlOrigin[h] = "doc" /\ hlDoc[h] = d THEN "verified" ELSE hlProv[h]]
  /\ hlConvertedFrom' = [h \in Highlights |-> IF hlOrigin[h] = "doc" /\ hlDoc[h] = d THEN d ELSE hlConvertedFrom[h]]
  /\ stepCount' = stepCount + 1
  /\ UNCHANGED <<hlHash, hlCreated>>

Terminal ==
  stepCount = MaxSteps

Finish ==
  /\ Terminal
  /\ UNCHANGED vars

Next ==
  \/ \E h \in Highlights, d \in Documents : CreateDocHighlight(h, d)
  \/ \E h \in Highlights : CreateDirectStandalone(h)
  \/ \E h \in Highlights : RejectDuplicateStandalone(h)
  \/ \E d \in Documents : DeleteDocumentConvert(d)
  \/ Finish

Spec == Init /\ [][Next]_vars /\ WF_vars(Next)

TypeOK ==
  /\ docAlive \in [Documents -> BOOLEAN]
  /\ hlOrigin \in [Highlights -> {"none", "doc", "direct", "converted"}]
  /\ hlDoc \in [Highlights -> Documents \cup {"none"}]
  /\ hlProv \in [Highlights -> {"none", "unverified", "verified"}]
  /\ hlHash \in [Highlights -> {"t1"}]
  /\ hlConvertedFrom \in [Highlights -> Documents \cup {"none"}]
  /\ hlCreated \in [Highlights -> BOOLEAN]
  /\ stepCount \in 0..MaxSteps

ExclusiveOrigin ==
  \A h \in Highlights :
    hlOrigin[h] # "none" => ((hlDoc[h] # "none") # (hlProv[h] # "none"))

NoHighlightLost ==
  \A h \in Highlights : hlCreated[h] => hlOrigin[h] # "none"

DirectStandaloneHashUnique ==
  \A a, b \in Highlights :
    (hlOrigin[a] = "direct" /\ hlOrigin[b] = "direct" /\ hlHash[a] = hlHash[b]) => a = b

DeletedDocHasNoAttachedHighlights ==
  \A h \in Highlights : hlDoc[h] # "none" => docAlive[hlDoc[h]]

Ends == <>(Terminal)
=============================================================================
