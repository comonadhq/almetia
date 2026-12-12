---- MODULE RetrievalHybridRanking ----
EXTENDS Naturals, Sequences, FiniteSets

VARIABLES stage, ftsScore, vecDist, ftsOrder, vecOrder, ftsRank, vecRank, rrfScore, winner

vars == << stage, ftsScore, vecDist, ftsOrder, vecOrder, ftsRank, vecRank, rrfScore, winner >>

Records == {"doc", "note"}
FtsScores == {1, 2}
VecDists == {0, 1, 2}
Orders == {<<"doc", "note">>, <<"note", "doc">>}
Stages == {"init", "ranked", "fused"}

ValidFtsOrder(scores, ord) ==
  scores[ord[1]] >= scores[ord[2]]

ValidVecOrder(dists, ord) ==
  dists[ord[1]] <= dists[ord[2]]

RankWeight(r) ==
  IF r = 1 THEN 62 ELSE 61

Init ==
  /\ stage = "init"
  /\ ftsScore \in [Records -> FtsScores]
  /\ vecDist \in [Records -> VecDists]
  /\ ftsOrder \in { o \in Orders : ValidFtsOrder(ftsScore, o) }
  /\ vecOrder \in { o \in Orders : ValidVecOrder(vecDist, o) }
  /\ ftsRank = [r \in Records |-> 0]
  /\ vecRank = [r \in Records |-> 0]
  /\ rrfScore = [r \in Records |-> 0]
  /\ winner = "none"

TypeOK ==
  /\ stage \in Stages
  /\ ftsScore \in [Records -> FtsScores]
  /\ vecDist \in [Records -> VecDists]
  /\ ftsOrder \in Orders
  /\ vecOrder \in Orders
  /\ ftsRank \in [Records -> 0..2]
  /\ vecRank \in [Records -> 0..2]
  /\ rrfScore \in [Records -> 0..124]
  /\ winner \in {"none", "doc", "note"}

AssignCompetitionRanks ==
  /\ stage = "init"
  /\ ftsRank' = [r \in Records |->
       1 + Cardinality({ other \in Records : ftsScore[other] > ftsScore[r] })]
  /\ vecRank' = [r \in Records |->
       1 + Cardinality({ other \in Records : vecDist[other] < vecDist[r] })]
  /\ stage' = "ranked"
  /\ UNCHANGED << ftsScore, vecDist, ftsOrder, vecOrder, rrfScore, winner >>

FuseRanks ==
  /\ stage = "ranked"
  /\ rrfScore' = [r \in Records |-> RankWeight(ftsRank[r]) + RankWeight(vecRank[r])]
  /\ winner' = IF RankWeight(ftsRank["doc"]) + RankWeight(vecRank["doc"]) >
                  RankWeight(ftsRank["note"]) + RankWeight(vecRank["note"])
               THEN "doc"
               ELSE IF RankWeight(ftsRank["note"]) + RankWeight(vecRank["note"]) >
                       RankWeight(ftsRank["doc"]) + RankWeight(vecRank["doc"])
                    THEN "note"
                    ELSE "doc"
  /\ stage' = "fused"
  /\ UNCHANGED << ftsScore, vecDist, ftsOrder, vecOrder, ftsRank, vecRank >>

Done ==
  /\ stage = "fused"
  /\ UNCHANGED vars

Next ==
  \/ AssignCompetitionRanks
  \/ FuseRanks
  \/ Done

Spec == Init /\ [][Next]_vars

DominatedRecordNeverWins ==
  stage = "fused" =>
    /\ ((ftsScore["doc"] = ftsScore["note"] /\ vecDist["doc"] < vecDist["note"])
          => (winner = "doc" /\ rrfScore["doc"] > rrfScore["note"]))
    /\ ((ftsScore["doc"] = ftsScore["note"] /\ vecDist["note"] < vecDist["doc"])
          => (winner = "note" /\ rrfScore["note"] > rrfScore["doc"]))
    /\ ((vecDist["doc"] = vecDist["note"] /\ ftsScore["doc"] > ftsScore["note"])
          => (winner = "doc" /\ rrfScore["doc"] > rrfScore["note"]))
    /\ ((vecDist["doc"] = vecDist["note"] /\ ftsScore["note"] > ftsScore["doc"])
          => (winner = "note" /\ rrfScore["note"] > rrfScore["doc"]))
    /\ ((ftsScore["doc"] = ftsScore["note"] /\ vecDist["doc"] = vecDist["note"])
          => (winner = "doc" /\ rrfScore["doc"] = rrfScore["note"]))

====
