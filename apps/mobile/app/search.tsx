import {
  BrainStateSchema,
  LibrarySearchEntityKindSchema,
  TriageStateSchema,
} from "@almetia/schemas";
import { useNetworkState } from "expo-network";
import { Link, useFocusEffect } from "expo-router";
import { useCallback, useMemo, useState } from "react";
import {
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  View,
} from "react-native";
import { useMobileAuth } from "@/lib/auth/auth-context";
import { DEFAULT_MOBILE_API_URL } from "@/lib/auth/supabase";
import { getMobileSpaceStore } from "@/lib/local-db";
import {
  createMobileSearchController,
  type MobileSearchError,
  type MobileSearchPage,
  type MobileSearchRequest,
} from "@/lib/mobile-search";
import {
  resolveReading,
  subscribeMobileSpaceView,
} from "@/lib/mobile-space-view";
import {
  describeReadingState,
  resolveReadingSurfaceState,
} from "@/lib/reading-states";
import { useMobileTheme } from "@/theme/theme-context";

type Filters = Pick<
  MobileSearchRequest,
  "types" | "readingStatuses" | "brainStatuses"
>;
const filters = [
  { field: "types", options: LibrarySearchEntityKindSchema.options },
  { field: "readingStatuses", options: TriageStateSchema.options },
  { field: "brainStatuses", options: BrainStateSchema.options },
] as const;
const labels = {
  document: "Documents",
  highlight: "Highlights",
  note: "Notes",
  inbox: "Inbox",
  later: "Later",
  archived: "Archived",
  discarded: "Discarded",
  none: "Unsorted",
  reference: "Reference",
  evergreen: "Evergreen",
};

function FilterChips({
  value,
  onChange,
}: {
  readonly value: Filters;
  readonly onChange: (next: Filters) => void;
}) {
  const {
    tokens: { colors, radii },
  } = useMobileTheme();
  return (
    <View style={styles.chips}>
      {filters.map((group) =>
        group.options.map((option) => {
          const selected = value[group.field]?.[0] === option;
          return (
            <Pressable
              key={option}
              accessibilityRole="button"
              accessibilityState={{ selected }}
              onPress={() =>
                onChange({
                  ...value,
                  [group.field]: selected ? undefined : [option],
                })
              }
              style={[
                styles.chip,
                {
                  borderRadius: radii.large,
                  borderColor: selected ? colors.accent : colors.border,
                  backgroundColor: selected ? colors.accent : colors.surface,
                },
              ]}
            >
              <Text style={{ color: selected ? colors.onAccent : colors.text }}>
                {labels[option]}
              </Text>
            </Pressable>
          );
        }),
      )}
    </View>
  );
}

const failures = {
  unauthorized: "Sign in to search your verified Space.",
  forbidden: "You do not have access to this search.",
  payment_required: "Check your subscription to continue.",
  aborted: "Search canceled.",
  malformed_response: "The server sent an invalid search result.",
  http_error: "The server could not complete your search.",
  invalid_input: "Check the search text and filters.",
  unavailable: "Your library is unavailable.",
  stale: "Search changed. Try again.",
} satisfies Record<MobileSearchError, string>;

interface SearchState {
  readonly request: MobileSearchRequest;
  readonly loading: boolean;
  readonly error: MobileSearchError | null;
  readonly page: MobileSearchPage | null;
}

function useSearch(request: MobileSearchRequest) {
  const [controller] = useState(() =>
    createMobileSearchController({
      getStore: getMobileSpaceStore,
      apiBaseUrl: DEFAULT_MOBILE_API_URL,
    }),
  );
  const [state, setState] = useState<SearchState | null>(null);
  const run = useCallback(
    async (previous?: MobileSearchPage) => {
      const next = previous?.next;
      const pending = {
        request,
        loading: true,
        error: null,
        page: previous ?? null,
      };
      setState(pending);
      const result = await resolveReading(
        next
          ? { kind: "searchMore", controller, request, next }
          : { kind: "search", controller, request },
      );
      setState((current) =>
        current === pending
          ? {
              request,
              loading: false,
              error: result.ok ? null : result.error.reason,
              page: result.ok ? result.value.page : null,
            }
          : current,
      );
    },
    [controller, request],
  );
  useFocusEffect(
    useCallback(() => {
      const refresh = () => {
        void run();
      };
      const unsubscribe = subscribeMobileSpaceView(refresh);
      refresh();
      return () => {
        unsubscribe();
        controller.cancel();
      };
    }, [controller, run]),
  );
  return { state: state?.request === request ? state : null, run };
}

function ResultsStatus({ state }: { readonly state: SearchState | null }) {
  const { scheme } = useMobileTheme();
  const page = state?.page;
  const isEmpty = (page?.hits.length ?? 0) + (page?.projects.length ?? 0) === 0;
  const offline = page?.source === "fts5";
  const status = resolveReadingSurfaceState({
    isLoading: state?.loading ?? true,
    isEmpty,
    isOffline: offline,
    hasPendingWrites: page?.hasPendingWrites ?? false,
    hasFailure: Boolean(state?.error),
  });
  const info = describeReadingState(status, { scheme });
  const source =
    page && status !== "offline" ? (offline ? "Offline · " : "Online · ") : "";
  const message = state?.error
    ? failures[state.error]
    : status === "empty"
      ? "No matches"
      : info.label;
  return (
    <Text
      accessibilityRole={info.accessibilityRole}
      accessibilityLiveRegion={info.accessibilityLiveRegion}
      style={[styles.meta, { color: info.textColor }]}
    >
      {source}
      {message}
      {page && isEmpty && status !== "empty" ? " · No matches" : null}
    </Text>
  );
}

function SearchResults({ page }: { readonly page: MobileSearchPage }) {
  const {
    tokens: { colors, radii },
  } = useMobileTheme();
  const card = StyleSheet.flatten([
    styles.card,
    {
      backgroundColor: colors.surface,
      borderColor: colors.border,
      borderRadius: radii.medium,
    },
  ]);
  return (
    <>
      {page.hits.map((hit) => (
        <Link key={hit.id} href={hit.route} asChild>
          <Pressable style={card} accessibilityRole="link">
            <Text style={[styles.meta, { color: colors.textMuted }]}>
              {labels[hit.kind]}
              {hit.pendingSync ? " · Queued" : ""}
            </Text>
            {hit.title ? (
              <Text
                numberOfLines={2}
                style={[styles.title, { color: colors.text }]}
              >
                {hit.title}
              </Text>
            ) : null}
            <Text numberOfLines={4} style={{ color: colors.textMuted }}>
              {hit.segments.map((segment) => (
                <Text
                  key={segment.start}
                  style={
                    segment.marked
                      ? [styles.mark, { color: colors.text }]
                      : undefined
                  }
                >
                  {segment.text}
                </Text>
              ))}
            </Text>
          </Pressable>
        </Link>
      ))}
      {page.projects.length > 0 ? (
        <Text
          accessibilityRole="header"
          style={[styles.title, { color: colors.text }]}
        >
          Projects on this device
        </Text>
      ) : null}
      {page.projects.map((project) => (
        <Link key={project.id} href={project.route} asChild>
          <Pressable accessibilityRole="link" style={card}>
            <Text style={[styles.title, { color: colors.text }]}>
              {project.name}
            </Text>
            {project.pendingSync ? (
              <Text style={{ color: colors.textMuted }}>Queued</Text>
            ) : null}
          </Pressable>
        </Link>
      ))}
    </>
  );
}

function SearchResponse({
  request,
}: {
  readonly request: MobileSearchRequest;
}) {
  const {
    tokens: { colors },
  } = useMobileTheme();
  const { state, run } = useSearch(request);
  const page = state?.page;
  return (
    <>
      <ResultsStatus state={state} />
      {page ? <SearchResults page={page} /> : null}
      {state?.error || page?.next ? (
        <Pressable
          accessibilityRole="button"
          disabled={state?.loading}
          style={styles.action}
          onPress={() => void run(page ?? undefined)}
        >
          <Text style={[styles.title, { color: colors.accent }]}>
            {state?.error
              ? "Try again"
              : state?.loading
                ? "Loading…"
                : "Load more"}
          </Text>
        </Pressable>
      ) : null}
    </>
  );
}

export default function MobileSearchScreen() {
  const { session } = useMobileAuth();
  const {
    tokens: { colors, radii },
  } = useMobileTheme();
  const network = useNetworkState();
  const offline =
    network.isConnected === false || network.isInternetReachable === false;
  const [query, setQuery] = useState("");
  const [selection, setSelection] = useState<Filters>({});
  const request = useMemo(
    () => ({ query, session, offline, ...selection }),
    [query, session, offline, selection],
  );
  return (
    <ScrollView
      style={[styles.screen, { backgroundColor: colors.background }]}
      contentContainerStyle={styles.content}
      keyboardShouldPersistTaps="handled"
    >
      <TextInput
        value={query}
        onChangeText={setQuery}
        placeholder="Search your library and Projects"
        placeholderTextColor={colors.textFaint}
        accessibilityLabel="Search your library"
        maxLength={500}
        returnKeyType="search"
        style={[
          styles.searchInput,
          {
            borderColor: colors.border,
            backgroundColor: colors.surface,
            color: colors.text,
            borderRadius: radii.small,
          },
        ]}
      />
      <FilterChips value={selection} onChange={setSelection} />
      {query.trim().length === 0 ? (
        <Text style={{ color: colors.textMuted }}>
          Search Documents, Highlights, Notes, and Projects.
        </Text>
      ) : (
        <SearchResponse request={request} />
      )}
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1 },
  content: { padding: 16, gap: 12, paddingBottom: 32 },
  searchInput: {
    borderWidth: 1,
    paddingHorizontal: 12,
    paddingVertical: 10,
    fontSize: 16,
  },
  chips: { flexDirection: "row", flexWrap: "wrap", gap: 6 },
  chip: {
    borderWidth: 1,
    paddingHorizontal: 10,
    minHeight: 40,
    justifyContent: "center",
  },
  card: { borderWidth: 1, padding: 12, gap: 4 },
  title: { fontSize: 16, fontWeight: "600" },
  mark: { fontWeight: "700" },
  meta: { fontSize: 13 },
  action: { minHeight: 44, alignItems: "center", justifyContent: "center" },
});
