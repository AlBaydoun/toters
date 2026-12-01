import { StyleSheet } from "react-native";
import { theme } from "../lib/theme";

/** Shared styles for the newer screens, so they look like one app. */
export const ui = StyleSheet.create({
  container: { flex: 1, backgroundColor: theme.colors.background },
  content: { padding: theme.spacing(2), gap: theme.spacing(1.5) },
  card: {
    backgroundColor: theme.colors.surface, borderRadius: theme.radius.md, padding: theme.spacing(1.5),
    gap: theme.spacing(0.5), borderWidth: 1, borderColor: theme.colors.border,
  },
  row: { flexDirection: "row", alignItems: "center", justifyContent: "space-between", gap: theme.spacing(1) },
  body: { ...theme.type.body, color: theme.colors.text },
  strong: { ...theme.type.body, color: theme.colors.text, fontWeight: "700" },
  muted: { ...theme.type.caption, color: theme.colors.textMuted },
  danger: { ...theme.type.body, color: theme.colors.danger },
  input: {
    borderWidth: 1, borderColor: theme.colors.border, borderRadius: theme.radius.sm,
    padding: theme.spacing(1.5), fontSize: 16, color: theme.colors.text, backgroundColor: theme.colors.background,
  },
  chips: { flexDirection: "row", flexWrap: "wrap", gap: theme.spacing(1) },
  chip: {
    borderWidth: 1, borderColor: theme.colors.border, borderRadius: 999,
    paddingVertical: theme.spacing(0.75), paddingHorizontal: theme.spacing(1.5),
  },
  chipOn: { backgroundColor: theme.colors.primary, borderColor: theme.colors.primary },
  chipText: { ...theme.type.caption, color: theme.colors.text, fontWeight: "600" },
  chipTextOn: { color: "#fff" },
  primary: {
    backgroundColor: theme.colors.primary, borderRadius: theme.radius.md,
    paddingVertical: theme.spacing(2), alignItems: "center",
  },
  primaryText: { color: "#fff", fontSize: 16, fontWeight: "700" },
  secondary: {
    borderColor: theme.colors.border, borderWidth: 1, borderRadius: theme.radius.md,
    paddingVertical: theme.spacing(1.5), alignItems: "center",
  },
  secondaryText: { ...theme.type.body, color: theme.colors.text },
  link: { ...theme.type.body, color: theme.colors.primary, fontWeight: "600" },
});
