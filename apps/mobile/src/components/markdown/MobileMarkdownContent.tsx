import { useRouter } from "expo-router";
import type {
  Blockquote,
  Code,
  Heading,
  Image as MdastImage,
  Link as MdastLink,
  List,
  ListItem,
  Paragraph,
  PhrasingContent,
  RootContent,
  Table,
} from "mdast";
import { Fragment, useCallback, useMemo } from "react";
import {
  Image,
  Linking,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from "react-native";
import { useMobileAuth } from "@/lib/auth/auth-context";
import { getMobileSpaceStore } from "@/lib/local-db";
import { resolveVerifiedCachedMediaUri } from "@/lib/mobile-media";
import { useMobileTheme } from "@/theme/theme-context";
import {
  collectMarkdownDefinitions,
  extractClozePlaceholders,
  formatClozePlaceholdersAsText,
  type MobileAlmetiaLink,
  type MobileMarkdownClozeMode,
  parseAlmetiaMarkdownUri,
  parseInlineMarkdownPhrasing,
  parseMobileMarkdownAst,
  parseMobileMediaUri,
  splitClozePlaceholderText,
  transformMarkdownUrl,
} from "./markdown-helpers";

export interface MobileMarkdownContentProps {
  readonly markdown: string;
  readonly clozeMode?: MobileMarkdownClozeMode | undefined;
  readonly resolveMediaUri?: ((mediaId: string) => string | null) | undefined;
  readonly onAlmetiaLinkPress?: ((link: MobileAlmetiaLink) => void) | undefined;
  readonly compact?: boolean | undefined;
}

export function MobileMarkdownContent({
  markdown,
  clozeMode,
  resolveMediaUri,
  onAlmetiaLinkPress,
  compact = false,
}: MobileMarkdownContentProps) {
  const { tokens } = useMobileTheme();
  const { session, userEmail } = useMobileAuth();
  const sessionUserId = session?.user.id ?? userEmail ?? null;
  const router = useRouter();

  const effectiveResolveMediaUri = useCallback(
    (mediaId: string): string | null => {
      if (resolveMediaUri !== undefined) {
        return resolveMediaUri(mediaId);
      }
      return resolveVerifiedCachedMediaUri({
        sessionUserId,
        getStore: getMobileSpaceStore,
        mediaId,
      });
    },
    [resolveMediaUri, sessionUserId],
  );

  const preparedCloze = useMemo(
    () => (clozeMode !== undefined ? extractClozePlaceholders(markdown) : null),
    [clozeMode, markdown],
  );

  const ast = useMemo(
    () =>
      parseMobileMarkdownAst(
        preparedCloze !== null ? preparedCloze.markdown : markdown,
      ),
    [markdown, preparedCloze],
  );

  const definitions = useMemo(() => collectMarkdownDefinitions(ast), [ast]);

  const handleLinkPress = useCallback(
    (rawUrl: string) => {
      const safe = transformMarkdownUrl(rawUrl);
      if (safe.length === 0) return;
      const almetiaLink = parseAlmetiaMarkdownUri(safe);
      if (almetiaLink !== null) {
        if (onAlmetiaLinkPress !== undefined) {
          onAlmetiaLinkPress(almetiaLink);
          return;
        }
        if (almetiaLink.entityType === "document") {
          router.push(`/document/${almetiaLink.entityId}`);
        } else if (almetiaLink.entityType === "note") {
          router.push(`/notes/${almetiaLink.entityId}`);
        } else {
          router.push("/highlights");
        }
        return;
      }
      if (
        safe.startsWith("http://") ||
        safe.startsWith("https://") ||
        safe.startsWith("mailto:")
      ) {
        void Linking.openURL(safe);
      }
    },
    [onAlmetiaLinkPress, router],
  );

  const renderInline = (
    nodes: readonly PhrasingContent[],
    keyPrefix: string,
    allowCloze = true,
  ): React.ReactNode =>
    nodes.map((node, idx) => {
      const key = `${keyPrefix}-${idx}`;
      switch (node.type) {
        case "text": {
          if (
            !allowCloze ||
            clozeMode === undefined ||
            preparedCloze === null ||
            preparedCloze.tokens.size === 0
          ) {
            return <Fragment key={key}>{node.value}</Fragment>;
          }
          const parts = splitClozePlaceholderText(
            node.value,
            preparedCloze.tokens,
          );
          if (parts.every((part) => part.kind === "text")) {
            return <Fragment key={key}>{node.value}</Fragment>;
          }
          return (
            <Fragment key={key}>
              {parts.map((part, partIdx) => {
                if (part.kind === "text") {
                  return (
                    <Fragment key={`${key}-t-${partIdx}`}>
                      {part.value}
                    </Fragment>
                  );
                }
                const { placeholder } = part;
                if (clozeMode === "masked") {
                  const label =
                    placeholder.hint !== undefined &&
                    placeholder.hint.trim().length > 0
                      ? `[${placeholder.hint.trim()}]`
                      : "[...]";
                  return (
                    <Text
                      key={`${key}-c-${partIdx}`}
                      style={{
                        backgroundColor: tokens.colors.surfaceRaised,
                        color: tokens.colors.accent,
                        fontWeight: "700",
                      }}
                    >
                      {` ${label} `}
                    </Text>
                  );
                }
                const revealedNodes = parseInlineMarkdownPhrasing(
                  placeholder.answerMarkdown,
                );
                return (
                  <Text
                    key={`${key}-c-${partIdx}`}
                    style={{
                      backgroundColor: tokens.colors.surfaceRaised,
                      color: tokens.colors.accent,
                      fontWeight: "700",
                    }}
                  >
                    {" "}
                    {renderInline(
                      revealedNodes,
                      `${key}-c-${partIdx}-r`,
                      false,
                    )}{" "}
                  </Text>
                );
              })}
            </Fragment>
          );
        }
        case "strong":
          return (
            <Text key={key} style={styles.bold}>
              {renderInline(node.children, key, allowCloze)}
            </Text>
          );
        case "emphasis":
          return (
            <Text key={key} style={styles.italic}>
              {renderInline(node.children, key, allowCloze)}
            </Text>
          );
        case "delete":
          return (
            <Text key={key} style={styles.strike}>
              {renderInline(node.children, key, allowCloze)}
            </Text>
          );
        case "inlineCode":
          return (
            <Text
              key={key}
              style={[
                styles.inlineCode,
                {
                  backgroundColor: tokens.colors.surfaceRaised,
                  color: tokens.colors.text,
                },
              ]}
            >
              {` ${node.value} `}
            </Text>
          );
        case "break":
          return <Text key={key}>{"\n"}</Text>;
        case "link": {
          const linkNode: MdastLink = node;
          const safe = transformMarkdownUrl(linkNode.url);
          if (safe.length === 0) {
            return (
              <Text key={key}>
                {renderInline(linkNode.children, key, allowCloze)}
              </Text>
            );
          }
          const isAlmetia = parseAlmetiaMarkdownUri(safe) !== null;
          return (
            <Text
              key={key}
              accessibilityRole="link"
              onPress={() => handleLinkPress(safe)}
              style={[
                styles.link,
                {
                  color: tokens.colors.accent,
                  ...(isAlmetia
                    ? {
                        backgroundColor: tokens.colors.surfaceRaised,
                        fontWeight: "600" as const,
                      }
                    : {}),
                },
              ]}
            >
              {renderInline(linkNode.children, key, allowCloze)}
            </Text>
          );
        }
        case "linkReference": {
          const rawUrl = definitions.get(node.identifier.toLowerCase()) ?? "";
          const safe = transformMarkdownUrl(rawUrl);
          if (safe.length === 0) {
            return (
              <Text key={key}>
                {renderInline(node.children, key, allowCloze)}
              </Text>
            );
          }
          const isAlmetia = parseAlmetiaMarkdownUri(safe) !== null;
          return (
            <Text
              key={key}
              accessibilityRole="link"
              onPress={() => handleLinkPress(safe)}
              style={[
                styles.link,
                {
                  color: tokens.colors.accent,
                  ...(isAlmetia
                    ? {
                        backgroundColor: tokens.colors.surfaceRaised,
                        fontWeight: "600" as const,
                      }
                    : {}),
                },
              ]}
            >
              {renderInline(node.children, key, allowCloze)}
            </Text>
          );
        }
        case "image":
        case "imageReference": {
          const altLabel =
            formatClozePlaceholdersAsText(
              node.alt?.trim() ?? "",
              preparedCloze?.tokens,
              clozeMode,
            ) || "Image";
          return (
            <Text
              key={key}
              style={[
                styles.mediaInlineBadge,
                {
                  color: tokens.colors.textMuted,
                  backgroundColor: tokens.colors.surfaceRaised,
                },
              ]}
            >
              {` [${altLabel}] `}
            </Text>
          );
        }
        case "footnoteReference":
          return (
            <Text
              key={key}
              style={[styles.mediaInlineBadge, { color: tokens.colors.accent }]}
            >
              {`[${node.label ?? node.identifier}]`}
            </Text>
          );
        default: {
          if ("value" in node && typeof node.value === "string") {
            return <Text key={key}>{node.value}</Text>;
          }
          return null;
        }
      }
    });

  const renderStandaloneImage = (node: MdastImage, key: string) => {
    const mediaId = parseMobileMediaUri(node.url);
    const localUri =
      mediaId !== null ? effectiveResolveMediaUri(mediaId) : null;
    const formattedAlt = formatClozePlaceholdersAsText(
      node.alt?.trim() ?? "",
      preparedCloze?.tokens,
      clozeMode,
    );
    const alt = formattedAlt || "Image";
    if (localUri !== null && localUri.length > 0) {
      return (
        <View
          key={key}
          style={[
            styles.imageFrame,
            {
              borderColor: tokens.colors.border,
              backgroundColor: tokens.colors.surfaceRaised,
              borderRadius: tokens.radii.medium,
            },
          ]}
        >
          <Image
            source={{ uri: localUri }}
            accessibilityLabel={alt}
            resizeMode="contain"
            style={styles.cachedImage}
          />
          {node.alt ? (
            <Text
              style={[styles.imageCaption, { color: tokens.colors.textMuted }]}
            >
              {alt}
            </Text>
          ) : null}
        </View>
      );
    }
    const safeRemote = mediaId === null ? transformMarkdownUrl(node.url) : "";
    return (
      <Pressable
        key={key}
        disabled={safeRemote.length === 0}
        onPress={() => {
          if (safeRemote.length > 0) {
            handleLinkPress(safeRemote);
          }
        }}
        style={[
          styles.imagePlaceholder,
          {
            borderColor: tokens.colors.border,
            backgroundColor: tokens.colors.surfaceRaised,
            borderRadius: tokens.radii.medium,
          },
        ]}
      >
        <Text
          style={[styles.imagePlaceholderTitle, { color: tokens.colors.text }]}
        >
          {alt}
        </Text>
        <Text
          style={[
            styles.imagePlaceholderSub,
            { color: tokens.colors.textMuted },
          ]}
        >
          {mediaId !== null
            ? "Image unavailable offline"
            : safeRemote.length > 0
              ? "External image blocked (tap to open)"
              : "Image"}
        </Text>
      </Pressable>
    );
  };

  const renderBlock = (node: RootContent, key: string): React.ReactNode => {
    const bodySize = compact ? 13 : 15;
    const bodyLineHeight = compact ? 19 : 22;

    switch (node.type) {
      case "heading": {
        const h: Heading = node;
        const sizeByDepth: Readonly<Record<number, number>> = {
          1: compact ? 18 : 22,
          2: compact ? 16 : 19,
          3: compact ? 15 : 17,
          4: 15,
          5: 14,
          6: 13,
        };
        const fontSize = sizeByDepth[h.depth] ?? 15;
        return (
          <Text
            key={key}
            accessibilityRole="header"
            style={[
              styles.heading,
              {
                color: tokens.colors.text,
                fontSize,
                lineHeight: Math.round(fontSize * 1.3),
              },
            ]}
          >
            {renderInline(h.children, key)}
          </Text>
        );
      }
      case "paragraph": {
        const p: Paragraph = node;
        const sole = p.children.length === 1 ? p.children[0] : undefined;
        if (sole?.type === "image") {
          return renderStandaloneImage(sole, key);
        }
        if (sole?.type === "imageReference") {
          const resolvedUrl =
            definitions.get(sole.identifier.toLowerCase()) ?? "";
          if (resolvedUrl.length > 0) {
            return renderStandaloneImage(
              {
                type: "image",
                url: resolvedUrl,
                alt: sole.alt ?? null,
              },
              key,
            );
          }
        }
        return (
          <Text
            key={key}
            selectable
            style={{
              color: tokens.colors.text,
              fontSize: bodySize,
              lineHeight: bodyLineHeight,
            }}
          >
            {renderInline(p.children, key)}
          </Text>
        );
      }
      case "blockquote": {
        const bq: Blockquote = node;
        return (
          <View
            key={key}
            style={[
              styles.blockquote,
              { borderLeftColor: tokens.colors.border },
            ]}
          >
            {bq.children.map((child, idx) =>
              renderBlock(child, `${key}-bq-${idx}`),
            )}
          </View>
        );
      }
      case "list": {
        const list: List = node;
        const startNum = list.start ?? 1;
        return (
          <View key={key} style={styles.listContainer}>
            {list.children.map((item: ListItem, idx) => {
              const marker =
                item.checked === true
                  ? "[x]"
                  : item.checked === false
                    ? "[ ]"
                    : list.ordered
                      ? `${startNum + idx}.`
                      : "•";
              return (
                <View key={`${key}-li-${idx}`} style={styles.listRow}>
                  <Text
                    style={[
                      styles.listMarker,
                      {
                        color: tokens.colors.textMuted,
                        fontSize: bodySize,
                        lineHeight: bodyLineHeight,
                      },
                    ]}
                  >
                    {marker}
                  </Text>
                  <View style={styles.listBody}>
                    {item.children.map((child, cIdx) =>
                      renderBlock(child, `${key}-li-${idx}-${cIdx}`),
                    )}
                  </View>
                </View>
              );
            })}
          </View>
        );
      }
      case "code": {
        const codeNode: Code = node;
        return (
          <ScrollView
            key={key}
            horizontal
            style={[
              styles.codeBlock,
              {
                backgroundColor: tokens.colors.surfaceRaised,
                borderColor: tokens.colors.border,
                borderRadius: tokens.radii.small,
              },
            ]}
          >
            <Text
              selectable
              style={[styles.codeText, { color: tokens.colors.text }]}
            >
              {codeNode.value}
            </Text>
          </ScrollView>
        );
      }
      case "table": {
        const table: Table = node;
        return (
          <ScrollView
            key={key}
            horizontal
            style={[
              styles.tableScroll,
              {
                borderColor: tokens.colors.border,
                borderRadius: tokens.radii.small,
              },
            ]}
          >
            <View>
              {table.children.map((row, rowIdx) => (
                <View
                  key={`${key}-tr-${rowIdx}`}
                  style={[
                    styles.tableRow,
                    {
                      borderBottomColor: tokens.colors.border,
                      backgroundColor:
                        rowIdx === 0
                          ? tokens.colors.surfaceRaised
                          : tokens.colors.surface,
                    },
                  ]}
                >
                  {row.children.map((cell, cellIdx) => (
                    <View
                      key={`${key}-td-${rowIdx}-${cellIdx}`}
                      style={[
                        styles.tableCell,
                        { borderRightColor: tokens.colors.border },
                      ]}
                    >
                      <Text
                        style={[
                          styles.tableCellText,
                          rowIdx === 0 ? styles.bold : null,
                          { color: tokens.colors.text },
                        ]}
                      >
                        {renderInline(
                          cell.children,
                          `${key}-c-${rowIdx}-${cellIdx}`,
                        )}
                      </Text>
                    </View>
                  ))}
                </View>
              ))}
            </View>
          </ScrollView>
        );
      }
      case "footnoteDefinition":
        return (
          <View
            key={key}
            style={[
              styles.blockquote,
              { borderLeftColor: tokens.colors.border },
            ]}
          >
            <Text
              style={[
                styles.imagePlaceholderSub,
                { color: tokens.colors.textMuted },
              ]}
            >
              {`[${node.label ?? node.identifier}]`}
            </Text>
            {node.children.map((child, idx) =>
              renderBlock(child, `${key}-fn-${idx}`),
            )}
          </View>
        );
      case "thematicBreak":
        return (
          <View
            key={key}
            style={[styles.rule, { backgroundColor: tokens.colors.separator }]}
          />
        );
      default:
        return null;
    }
  };

  if (markdown.trim().length === 0) {
    return null;
  }

  return (
    <View style={compact ? styles.compactRoot : styles.root}>
      {ast.children.map((node, idx) => renderBlock(node, `md-${idx}`))}
    </View>
  );
}

const styles = StyleSheet.create({
  root: { gap: 8 },
  compactRoot: { gap: 5 },
  heading: { fontWeight: "700", marginTop: 4 },
  bold: { fontWeight: "700" },
  italic: { fontStyle: "italic" },
  strike: { textDecorationLine: "line-through" },
  inlineCode: {
    fontFamily: "Courier",
    fontSize: 13,
  },
  link: { textDecorationLine: "underline" },
  mediaInlineBadge: { fontSize: 12, fontWeight: "600" },
  blockquote: {
    borderLeftWidth: 3,
    paddingLeft: 12,
    gap: 4,
  },
  listContainer: { gap: 4 },
  listRow: { flexDirection: "row", alignItems: "flex-start", gap: 8 },
  listMarker: { minWidth: 20, fontWeight: "600" },
  listBody: { flex: 1, gap: 4 },
  codeBlock: {
    borderWidth: 1,
    padding: 10,
  },
  codeText: {
    fontFamily: "Courier",
    fontSize: 12,
    lineHeight: 18,
  },
  tableScroll: { borderWidth: 1 },
  tableRow: { flexDirection: "row", borderBottomWidth: 1 },
  tableCell: {
    minWidth: 96,
    maxWidth: 220,
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderRightWidth: 1,
  },
  tableCellText: { fontSize: 13, lineHeight: 18 },
  rule: { height: 1, marginVertical: 4 },
  imageFrame: {
    borderWidth: 1,
    padding: 8,
    gap: 6,
    alignItems: "center",
  },
  cachedImage: {
    width: "100%",
    height: 200,
  },
  imageCaption: { fontSize: 12 },
  imagePlaceholder: {
    borderWidth: 1,
    padding: 12,
    gap: 4,
  },
  imagePlaceholderTitle: { fontSize: 13, fontWeight: "600" },
  imagePlaceholderSub: { fontSize: 12 },
});
