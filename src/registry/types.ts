export type RegistryKind = "governance" | "living-agent" | "physical-character";

export type RuntimeStatus = "not_implemented" | "not_an_ai_agent";

export type RegistryEntry = {
  id: string;
  displayName: string;
  kind: RegistryKind;
  title: string;
  domain: string;
  runtimeStatus: RuntimeStatus;
};
