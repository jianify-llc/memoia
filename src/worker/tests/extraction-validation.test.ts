import test from "node:test";
import assert from "node:assert/strict";
import { normalizeExtraction, validateFacts, validateFactTime } from "../src/temporal";
import factSchema from "../src/fact-schema.json";
const messages = [
  {
    message_id: "a",
    role: "user" as const,
    content: "I moved in May 2024.",
    occurred_at: "2024-05-10T00:00:00Z",
  },
  {
    message_id: "b",
    role: "user" as const,
    content: "That is right.",
    occurred_at: "2024-05-11T00:00:00Z",
  },
];
const fact = () => ({
  content: "The user moved in May 2024.",
  subject: "the user",
  reporter: "the user",
  certainty: "asserted",
  fact_time: {
    start: "2024-05-01",
    end: "2024-05-31",
    precision: "month",
    evidence: [{ message_id: "a", expression: "May 2024" }],
  },
  any_of: [{ all_of: ["a"] }],
});
test("normalizes any_of/all_of and keeps only supplied user buckets", () => {
  const result = normalizeExtraction(
    {
      messages: [
        { message_id: "a", facts: [fact()] },
        { message_id: "b", facts: [] },
      ],
    },
    messages,
  );
  assert.deepEqual(result[0].support_groups, [["a"]]);
  assert.equal(result[0].fact_time?.precision, "month");
  assert.throws(() =>
    normalizeExtraction(
      { messages: [{ message_id: "a", facts: [fact()] }] },
      messages,
    ),
  );
});
test("time evidence accepts canonically equivalent text without changing the source or quote", () => {
  const { any_of, ...entry } = fact();
  for (const phrase of ["l'été", "Büro", "Mañana", "coração", "Świeża", "泳いだ", "서울"]) {
    const nfd = phrase.normalize("NFD");
    assert.notEqual(nfd, phrase);
    for (const [source, expression] of [[nfd, phrase], [phrase, nfd]]) {
      const message = { ...messages[0], content: `…${source}…` };
      const fact_time = { ...entry.fact_time, evidence: [{ message_id: "a", expression }] };
      const [validated] = validateFacts({
        facts: [{ ...entry, fact_time, support_groups: [any_of[0].all_of] }],
      }, [message]);
      assert.equal(message.content, `…${source}…`);
      assert.equal(validated.fact_time?.evidence[0].expression, expression);
    }
  }
});

test("rejects time anchors outside evidence and invented quotes", () => {
  const invalid = [
    { ...fact(), any_of: [{ all_of: ["b"] }] },
    {
      ...fact(),
      fact_time: {
        ...fact().fact_time,
        evidence: [{ message_id: "a", expression: "April" }],
      },
    },
  ];
  for (const f of invalid)
    assert.throws(() =>
      normalizeExtraction(
        {
          messages: [
            { message_id: "a", facts: [f] },
            { message_id: "b", facts: [] },
          ],
        },
        messages,
      ),
    );
});
test("rejects incorrect calendar boundaries and duplicated independent groups", () => {
  const invalid = [
    { ...fact(), fact_time: { ...fact().fact_time, end: "2024-05-30" } },
    { ...fact(), any_of: [{ all_of: ["a"] }, { all_of: ["a"] }] },
  ];
  for (const f of invalid)
    assert.throws(() =>
      normalizeExtraction(
        {
          messages: [
            { message_id: "a", facts: [f] },
            { message_id: "b", facts: [] },
          ],
        },
        messages,
      ),
    );
});
test("accepts unknown precision with null dates and rejects non-null dates", () => {
  const unknownFact = {
    ...fact(),
    fact_time: {
      precision: "unknown" as const,
      start: null,
      end: null,
      evidence: [{ message_id: "a", expression: "May 2024" }],
    },
  };
  const accepted = normalizeExtraction(
    {
      messages: [
        { message_id: "a", facts: [unknownFact] },
        { message_id: "b", facts: [] },
      ],
    },
    messages,
  );
  assert.equal(accepted[0].fact_time?.precision, "unknown");
  assert.equal(accepted[0].fact_time?.start, null);
  assert.equal(accepted[0].fact_time?.end, null);
  assert.throws(() =>
    validateFactTime({
      precision: "unknown",
      start: "2024-05-01",
      end: null,
      evidence: [{ message_id: "a", expression: "May 2024" }],
    }),
  );
});
test("rejects out-of-range hallucinated years while keeping realistic historical dates", () => {
  const ev = [{ message_id: "a", expression: "May 2024" }];
  for (const bad of ["0713-09-27", "1799-12-31", "2151-01-01", "2961-02-27"]) {
    assert.throws(() =>
      validateFactTime({ precision: "day", start: bad, end: bad, evidence: ev }),
    );
  }
  assert.doesNotThrow(() =>
    validateFactTime({ precision: "day", start: "1895-03-01", end: "1895-03-01", evidence: ev }),
  );
  assert.doesNotThrow(() =>
    validateFactTime({ precision: "day", start: "2150-12-31", end: "2150-12-31", evidence: ev }),
  );
});
test("fact-schema places UnresolvedFactTime before DatedFactTime and precision first", () => {
  const anyOf = factSchema.$defs.MessageFact.properties.fact_time.anyOf;
  assert.equal((anyOf[0] as { $ref?: string }).$ref, "#/$defs/UnresolvedFactTime");
  assert.equal((anyOf[1] as { $ref?: string }).$ref, "#/$defs/DatedFactTime");
  assert.equal(factSchema.$defs.UnresolvedFactTime.required[0], "precision");
  assert.equal(factSchema.$defs.DatedFactTime.required[0], "precision");
  assert.equal(Object.keys(factSchema.$defs.UnresolvedFactTime.properties)[0], "precision");
  assert.equal(Object.keys(factSchema.$defs.DatedFactTime.properties)[0], "precision");
});
