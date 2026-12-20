---- MODULE LibraryConsent ----
EXTENDS Naturals

Read == "[control:consent-visibility]"
Save == "[control:capture-replay]"
Change == "[control:consent-transaction]"

VARIABLES scenario, current, before, action
vars == <<scenario, current, before, action>>

State == [
  scope : {"library", "projects"}, sameSpace : BOOLEAN, member : BOOLEAN,
  source : BOOLEAN, tokenSource : BOOLEAN, archive : BOOLEAN,
  live : BOOLEAN, credential : BOOLEAN, otherClient : BOOLEAN,
  version : 0..1, pending : {"none", "queued", "committed", "denied"},
  preview : {"none", "ready", "stale"},
  queue : {"inbox", "archived"}, kept : BOOLEAN,
  result : {"none", "hidden", "summary", "body"}
]

Init ==
  /\ scenario \in {Read, Save, Change}
  /\ \E scope \in {"library", "projects"}, sameSpace, member, source, tokenSource, archive, kept \in BOOLEAN :
      /\ scenario # Read => ~source /\ ~tokenSource /\ ~archive /\ ~kept
      /\ current = [scope |-> scope, sameSpace |-> sameSpace, member |-> member,
            source |-> source, tokenSource |-> tokenSource, archive |-> archive,
            live |-> TRUE, credential |-> TRUE, otherClient |-> TRUE,
            version |-> 0, pending |-> "none", preview |-> "none",
            queue |-> "inbox", kept |-> kept, result |-> "none"]
  /\ before = current
  /\ action = "start"

Transition(name) ==
  /\ UNCHANGED scenario
  /\ before' = current
  /\ action' = name

InScope(s) == s.sameSpace /\ (s.scope = "library" \/ s.member)
Permitted(s) == s.live /\ s.credential /\ InScope(s)
Invalidate(s) == IF s.preview = "ready" THEN "stale" ELSE s.preview

Lookup ==
  /\ scenario = Read
  /\ Transition("lookup")
  /\ current' = [current EXCEPT !.result =
        IF ~Permitted(current) THEN "hidden"
        ELSE IF current.source /\ current.tokenSource THEN "body" ELSE "summary"]

Archive ==
  /\ scenario = Read /\ current.archive /\ Permitted(current)
  /\ Transition("archive")
  /\ current' = [current EXCEPT !.queue = "archived"]

RemoveMembership ==
  /\ current.member
  /\ Transition("remove")
  /\ current' = [current EXCEPT !.member = FALSE, !.preview = Invalidate(current)]

Revoke ==
  /\ current.live
  /\ Transition("revoke")
  /\ current' = [current EXCEPT !.live = FALSE, !.preview = Invalidate(current)]

ExpireCredential ==
  /\ current.credential
  /\ Transition("expire")
  /\ current' = [current EXCEPT !.credential = FALSE, !.preview = Invalidate(current)]

Submit ==
  /\ scenario = Save /\ current.pending = "none" /\ Permitted(current)
  /\ Transition("submit")
  /\ current' = [current EXCEPT !.pending = "queued"]

Replay ==
  /\ scenario = Save /\ current.pending = "queued"
  /\ Transition("replay")
  /\ current' = [current EXCEPT !.pending =
        IF Permitted(current) THEN "committed" ELSE "denied"]

Preview ==
  /\ scenario = Change /\ current.version = 0 /\ Permitted(current)
  /\ Transition("preview")
  /\ current' = [current EXCEPT !.preview = "ready"]

Replace ==
  /\ scenario = Change /\ current.preview = "ready" /\ current.version = 0
  /\ Transition("replace")
  /\ current' = [current EXCEPT !.version = 1, !.credential = FALSE, !.preview = "none"]

Rollback ==
  /\ scenario = Change /\ current.preview = "ready"
  /\ Transition("rollback")
  /\ current' = current

Next ==
  \/ Lookup \/ Archive \/ RemoveMembership \/ Revoke \/ ExpireCredential
  \/ Submit \/ Replay \/ Preview \/ Replace \/ Rollback
  \/ UNCHANGED vars

Spec == Init /\ [][Next]_vars

TypeOK == current \in State /\ before \in State

VisibleScope ==
  action = "lookup" =>
    ((current.result # "hidden") <=>
      (before.sameSpace /\ before.live /\ before.credential /\
        (before.member \/ before.scope # "projects")))

SourceMask ==
  (action = "lookup" /\ current.result # "hidden") =>
    ((current.result = "body") <=> (before.source /\ before.tokenSource))

ArchiveOnly ==
  action = "archive" =>
    /\ before.archive /\ Permitted(before)
    /\ current = [before EXCEPT !.queue = "archived"]

CaptureAuthority ==
  /\ (action = "submit" => Permitted(before))
  /\ (action = "replay" =>
        ((current.pending = "committed") <=>
          (before.live /\ before.credential /\ InScope(before))))

AtomicConsent ==
  /\ current.otherClient
  /\ (action = "rollback" => current = before)
  /\ (action = "replace" =>
        before.preview = "ready" /\ Permitted(before) /\ current.version = 1)

StaleCredential ==
  /\ (current.version = 1 => ~current.credential)
  /\ (~before.live => ~current.live)
  /\ (~before.credential => ~current.credential)
====
