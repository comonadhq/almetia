import { Redirect, useLocalSearchParams } from "expo-router";

function firstParam(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

export default function LegacyRecallRedirectScreen() {
  const params = useLocalSearchParams<{
    source?: string | string[];
    subjectKind?: string | string[];
    subjectId?: string | string[];
    projectId?: string | string[];
  }>();
  const forwarded: Record<string, string> = {};
  const source = firstParam(params.source);
  const subjectKind = firstParam(params.subjectKind);
  const subjectId = firstParam(params.subjectId);
  const projectId = firstParam(params.projectId);
  if (source !== undefined) forwarded.source = source;
  if (subjectKind !== undefined) forwarded.subjectKind = subjectKind;
  if (subjectId !== undefined) forwarded.subjectId = subjectId;
  if (projectId !== undefined) forwarded.projectId = projectId;

  return (
    <Redirect
      href={{
        pathname: "/(tabs)/review",
        params: forwarded,
      }}
    />
  );
}
