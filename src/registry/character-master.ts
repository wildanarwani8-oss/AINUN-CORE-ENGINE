import type { RegistryEntry } from "./types.ts";

/**
 * Initial registry transcription from the 21-name roster discussed with the Founder.
 * This is an identity catalogue only: it does not instantiate or activate AI agents.
 * Specializations not yet established in the available record are intentionally marked
 * "Belum ditetapkan" rather than inferred.
 */
export const CHARACTER_MASTER_REGISTRY = [
  {
    id: "founder",
    displayName: "FOUNDER",
    kind: "governance",
    title: "Founder — otoritas tertinggi",
    domain: "Keputusan final dan persetujuan kritis",
    runtimeStatus: "not_implemented"
  },
  {
    id: "ainun-core",
    displayName: "AINUN CORE",
    kind: "governance",
    title: "CEO — koordinasi operasional",
    domain: "Orkestrasi dan koordinasi seluruh agen",
    runtimeStatus: "not_implemented"
  },
  {
    id: "angel",
    displayName: "ANGEL",
    kind: "living-agent",
    title: "Division Lead",
    domain: "Strategy & Social Media",
    runtimeStatus: "not_implemented"
  },
  {
    id: "odysseus",
    displayName: "ODYSSEUS",
    kind: "living-agent",
    title: "Strategic Partner",
    domain: "Strategic Scenario Analysis",
    runtimeStatus: "not_implemented"
  },
  {
    id: "robert",
    displayName: "ROBERT",
    kind: "living-agent",
    title: "Division Lead",
    domain: "Technology, Website & Apps",
    runtimeStatus: "not_implemented"
  },
  {
    id: "achilles",
    displayName: "ACHILLES",
    kind: "living-agent",
    title: "Technical Partner",
    domain: "Technical Resilience, Testing & Risk Review",
    runtimeStatus: "not_implemented"
  },
  {
    id: "plato",
    displayName: "PLATO",
    kind: "living-agent",
    title: "Division Lead",
    domain: "Research & Innovation",
    runtimeStatus: "not_implemented"
  },
  {
    id: "ibn-sina",
    displayName: "IBN SINA",
    kind: "living-agent",
    title: "Research Partner",
    domain: "Historical Philosophy, Science & Medicine",
    runtimeStatus: "not_implemented"
  },
  {
    id: "ibn-rushd",
    displayName: "IBN RUSHD",
    kind: "living-agent",
    title: "Independent Specialist",
    domain: "Logic, Argumentation & Aristotelian Studies",
    runtimeStatus: "not_implemented"
  },
  {
    id: "antonio-cassano",
    displayName: "ANTONIO CASSANO",
    kind: "living-agent",
    title: "Division Lead",
    domain: "Creative Production",
    runtimeStatus: "not_implemented"
  },
  {
    id: "seneca",
    displayName: "SENECA",
    kind: "living-agent",
    title: "Review Partner",
    domain: "Narrative & Ethics Review",
    runtimeStatus: "not_implemented"
  },
  {
    id: "socrates",
    displayName: "SOCRATES",
    kind: "living-agent",
    title: "Division Lead",
    domain: "Education",
    runtimeStatus: "not_implemented"
  },
  {
    id: "al-farabi",
    displayName: "AL-FARABI",
    kind: "living-agent",
    title: "Knowledge Partner",
    domain: "Knowledge Classification & Curriculum Framework",
    runtimeStatus: "not_implemented"
  },
  {
    id: "rocky-gerung",
    displayName: "ROCKY GERUNG",
    kind: "living-agent",
    title: "Division Lead",
    domain: "Legal & Compliance",
    runtimeStatus: "not_implemented"
  },
  {
    id: "ibn-khaldun",
    displayName: "IBN KHALDUN",
    kind: "living-agent",
    title: "Context Partner",
    domain: "Social, Institutional & Civilization Context",
    runtimeStatus: "not_implemented"
  },
  {
    id: "nagita",
    displayName: "NAGITA",
    kind: "living-agent",
    title: "Division Lead",
    domain: "Finance & Commercial Revenue",
    runtimeStatus: "not_implemented"
  },
  {
    id: "fatimah-al-fihri",
    displayName: "FATIMAH AL-FIHRI",
    kind: "living-agent",
    title: "Living Agent",
    domain: "Belum ditetapkan",
    runtimeStatus: "not_implemented"
  },
  {
    id: "lubna-of-cordoba",
    displayName: "LUBNA OF CORDOBA",
    kind: "living-agent",
    title: "Living Agent",
    domain: "Belum ditetapkan",
    runtimeStatus: "not_implemented"
  },
  {
    id: "pak-guru-aidan",
    displayName: "PAK GURU AIDAN",
    kind: "physical-character",
    title: "Host Kelas Santai",
    domain: "Karakter fisik LYCEUM",
    runtimeStatus: "not_an_ai_agent"
  },
  {
    id: "kristoper-asnawi",
    displayName: "KRISTOPER ASNAWI",
    kind: "physical-character",
    title: "Host Kelas Santai",
    domain: "Karakter fisik LYCEUM",
    runtimeStatus: "not_an_ai_agent"
  },
  {
    id: "asep-sekelekton",
    displayName: "ASEP SEKELEKTON",
    kind: "physical-character",
    title: "Host Kelas Santai",
    domain: "Karakter fisik LYCEUM",
    runtimeStatus: "not_an_ai_agent"
  }
] as const satisfies readonly RegistryEntry[];

export function findCharacterMasterEntry(id: string): RegistryEntry | undefined {
  return CHARACTER_MASTER_REGISTRY.find((entry) => entry.id === id);
}

export function listCharacterMasterEntries(
  kind?: RegistryEntry["kind"]
): readonly RegistryEntry[] {
  return kind
    ? CHARACTER_MASTER_REGISTRY.filter((entry) => entry.kind === kind)
    : CHARACTER_MASTER_REGISTRY;
}
