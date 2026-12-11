interface Entry {
  id: number;
  label: string;
}

export function render(events: number[], directory: Entry[]): string[] {
  return events.map((id) => directory.find((entry) => entry.id === id)?.label ?? "Unknown");
}
