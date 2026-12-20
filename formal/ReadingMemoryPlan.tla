---- MODULE ReadingMemoryPlan ----
EXTENDS Naturals

Reading == "[control:read-and-practise]"
Sharing == "[control:grant-and-revoke]"
Approval == "[control:confirm-exact-change]"

VARIABLES scenario, before, current, action
vars == <<scenario, before, current, action>>

LibraryState == [
  queue : {"inbox", "later", "archived"},
  kept : BOOLEAN,
  learning : {"none", "active", "paused", "ended"},
  grade : 0..1,
  present : BOOLEAN,
  scope : {"library", "projects"},
  sameSpace : BOOLEAN,
  member : BOOLEAN,
  live : BOOLEAN,
  request : {"none", "end", "delete", "declined", "applied"},
  changed : BOOLEAN
]

Init ==
  /\ scenario \in {Reading, Sharing, Approval}
  /\ current \in LibraryState
  /\ current.queue # "archived"
  /\ current.learning # "ended"
  /\ current.grade = 0
  /\ current.present /\ current.live /\ ~current.changed
  /\ current.request = "none"
  /\ before = current
  /\ action = "start"

KeepState(s) == s
Archive(s) == [s EXCEPT !.queue = "archived"]
EndPractice(s) == [s EXCEPT !.learning = "ended"]
DeletePassage(s) == [EndPractice(s) EXCEPT !.present = FALSE]
CanRead(s) == s.live /\ s.sameSpace /\ s.present /\ (s.scope = "library" \/ s.member)
Eligible(s) == s.present /\ s.learning = "active" /\ (s.kept \/ s.queue = "archived")

RecordStep(label) ==
  /\ UNCHANGED scenario
  /\ action' = label
  /\ before' = current

MarkRead ==
  /\ scenario = Reading
  /\ RecordStep("archive")
  /\ current' = Archive(current)

Memorise ==
  /\ scenario = Reading
  /\ current.learning = "none"
  /\ RecordStep("confirm")
  /\ current' = [current EXCEPT !.learning = "active"]

Pause ==
  /\ scenario = Reading /\ current.learning = "active"
  /\ RecordStep("pause")
  /\ current' = [current EXCEPT !.learning = "paused"]

Resume ==
  /\ scenario = Reading /\ current.learning = "paused"
  /\ RecordStep("resume")
  /\ current' = [current EXCEPT !.learning = "active"]

Remove ==
  /\ scenario = Reading /\ current.learning \in {"paused", "active"}
  /\ RecordStep("end")
  /\ current' = EndPractice(current)

Grade ==
  /\ scenario = Reading /\ Eligible(current) /\ current.grade = 0
  /\ RecordStep("grade")
  /\ current' = [current EXCEPT !.grade = 1]

Practise ==
  /\ scenario = Reading /\ Eligible(current)
  /\ RecordStep("extra")
  /\ current' = KeepState(current)

Lookup ==
  /\ scenario = Sharing
  /\ RecordStep(IF CanRead(current) THEN "visible" ELSE "hidden")
  /\ current' = current

Unfile ==
  /\ scenario \in {Sharing, Approval} /\ current.member
  /\ RecordStep("unfile")
  /\ current' = [current EXCEPT !.member = FALSE]

Revoke ==
  /\ scenario \in {Sharing, Approval} /\ current.live
  /\ RecordStep("revoke")
  /\ current' = [current EXCEPT !.live = FALSE]

Propose ==
  /\ scenario = Approval /\ CanRead(current) /\ current.request = "none"
  /\ \E kind \in {"end", "delete"} :
       /\ kind = "delete" \/ current.learning \in {"active", "paused"}
       /\ RecordStep("propose")
       /\ current' = [current EXCEPT !.request = kind]

ChangeImpact ==
  /\ scenario = Approval /\ current.request \in {"end", "delete"}
  /\ RecordStep("edit")
  /\ current' = [current EXCEPT !.changed = TRUE]

Decline ==
  /\ scenario = Approval /\ current.request \in {"end", "delete"}
  /\ RecordStep("decline")
  /\ current' = [current EXCEPT !.request = "declined"]

Approve ==
  /\ scenario = Approval /\ current.request \in {"end", "delete"}
  /\ CanRead(current) /\ ~current.changed
  /\ LET result == IF current.request = "delete" THEN DeletePassage(current) ELSE EndPractice(current)
     IN /\ RecordStep("approve")
        /\ current' = [result EXCEPT !.request = "applied"]

Next ==
  \/ MarkRead \/ Memorise \/ Pause \/ Resume \/ Remove \/ Grade \/ Practise
  \/ Lookup \/ Unfile \/ Revoke
  \/ Propose \/ ChangeImpact \/ Decline \/ Approve
  \/ UNCHANGED vars

Spec == Init /\ [][Next]_vars

TypeOK == current \in LibraryState /\ before \in LibraryState
ArchiveOnly ==
  action = "archive" => current = [before EXCEPT !.queue = "archived"]
LearningChoice ==
  /\ (current.grade # before.grade => action = "grade" /\ Eligible(before))
  /\ (action = "extra" => current = before)
  /\ (action = "end" => current = [before EXCEPT !.learning = "ended"])
  /\ (current.learning = "active" /\ before.learning # "active" =>
        action \in {"confirm", "resume"})
  /\ (~current.present => current.learning = "ended")
VisibleScope ==
  action \in {"visible", "hidden"} =>
    ((action = "visible") <=>
       (current.live /\ current.present /\ current.sameSpace /\
         (current.scope # "projects" \/ current.member)))
ExactApproval ==
  scenario = Approval =>
    /\ (action # "approve" => current.present = before.present /\ current.learning = before.learning)
    /\ (action = "approve" =>
        /\ before.live /\ before.sameSpace /\ ~before.changed
        /\ before.scope = "library" \/ before.member
        /\ before.request \in {"delete", "end"} /\ current.request = "applied"
        /\ current.learning = "ended" /\ (current.present <=> before.request = "end"))
    /\ (before.request \in {"applied", "declined"} => current.request = before.request)

Composition ==
  /\ KeepState(Archive(current)) = Archive(current)
  /\ Archive(KeepState(current)) = Archive(current)
  /\ Archive(Archive(current)) = Archive(current)
  /\ EndPractice(Archive(current)) = Archive(EndPractice(current))

====
