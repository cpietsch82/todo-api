import { describe, expect, it } from "vitest";
import { extractMentionIds, mentionExcerpt } from "@/modules/todos/commentMentions";

const A = "3f2a5b1e-0000-4000-8000-000000000001";
const B = "3f2a5b1e-0000-4000-8000-000000000002";

describe("extractMentionIds", () => {
  it("should find the mentioned ids once, in order", () => {
    expect(extractMentionIds(`Hallo <@${B}> und <@${A}>, nochmal <@${B}>`)).toEqual([B, A]);
  });
  it.each([
    "<@123>",
    `<@${A.toUpperCase()}>`,
    `<@${A}`,
    `@${A}`,
    "",
  ])("should treat %j as plain text", (text) => {
    expect(extractMentionIds(text)).toEqual([]);
  });
  it("should find adjacent tokens", () => {
    expect(extractMentionIds(`<@${A}><@${B}>`)).toEqual([A, B]);
  });
  it("should give the same result for the same input every time", () => {
    const text = `Hallo <@${A}> und <@${B}>`;
    expect(extractMentionIds(text)).toEqual([A, B]);
    expect(extractMentionIds(text)).toEqual([A, B]);
  });
  it("should return nothing for a deleted comment", () => {
    expect(extractMentionIds(null)).toEqual([]);
  });
});

describe("mentionExcerpt", () => {
  const usernames = new Map([
    [A, "vera"],
    [B, "edda"],
  ]);
  const filler = (length: number) => "x".repeat(length);

  it("should replace every token with the username and an unknown id with @?", () => {
    const unknown = "3f2a5b1e-0000-4000-8000-000000000003";
    expect(mentionExcerpt(`<@${B}> fragt <@${A}> und <@${unknown}>`, A, usernames)).toBe("@edda fragt @vera und @?");
  });
  it("should keep a short text whole", () => {
    expect(mentionExcerpt(`Hallo <@${A}>, kannst du das übernehmen?`, A, usernames)).toBe(
      "Hallo @vera, kannst du das übernehmen?",
    );
  });
  it("should keep a text of exactly max characters whole", () => {
    const text = `${filler(75)}<@${A}>`;
    expect(mentionExcerpt(text, A, usernames)).toBe(`${filler(75)}@vera`);
  });
  it("should cut a long text around the mention at both ends", () => {
    const excerpt = mentionExcerpt(`${filler(200)} <@${A}> ${filler(200)}`, A, usernames);
    expect(excerpt.length).toBeLessThanOrEqual(80);
    expect(excerpt).toContain("@vera");
    expect(excerpt.startsWith("…")).toBe(true);
    expect(excerpt.endsWith("…")).toBe(true);
  });
  it("should only cut the end when the mention is at the start", () => {
    const excerpt = mentionExcerpt(`<@${A}> ${filler(200)}`, A, usernames);
    expect(excerpt.length).toBeLessThanOrEqual(80);
    expect(excerpt.startsWith("@vera")).toBe(true);
    expect(excerpt.endsWith("…")).toBe(true);
  });
  it("should only cut the start when the mention is at the end", () => {
    const excerpt = mentionExcerpt(`${filler(200)} <@${A}>`, A, usernames);
    expect(excerpt.length).toBeLessThanOrEqual(80);
    expect(excerpt.startsWith("…")).toBe(true);
    expect(excerpt.endsWith("@vera")).toBe(true);
  });
  it("should find the mention of the given user, not the first one", () => {
    const excerpt = mentionExcerpt(`<@${B}> ${filler(200)} <@${A}> ${filler(200)}`, A, usernames);
    expect(excerpt).toContain("@vera");
    expect(excerpt).not.toContain("@edda");
  });
  it("should respect a smaller max", () => {
    const excerpt = mentionExcerpt(`${filler(50)} <@${A}> ${filler(50)}`, A, usernames, 20);
    expect(excerpt.length).toBeLessThanOrEqual(20);
    expect(excerpt).toContain("@vera");
  });
  it("should turn line breaks into a single space", () => {
    expect(mentionExcerpt(`Hallo <@${A}>,\n\nbitte\r\nprüfen`, A, usernames)).toBe("Hallo @vera, bitte prüfen");
  });
});
