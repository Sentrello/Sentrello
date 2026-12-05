import { expect, test } from "bun:test";
import { checkAnswers, type Question } from "./questions";

/**
 * The booking form is on a public page, so `required` in the markup is a
 * courtesy to the customer and nothing more. These are the checks that hold.
 */

const question = (over: Partial<Question> = {}): Question => ({
  id: "q1",
  label: "Breed",
  kind: "text",
  options: null,
  required: false,
  position: 0,
  ...over,
});

test("an answer nobody asked for is not stored", () => {
  const { answers } = checkAnswers([question()], {
    q_q1: "Border collie",
    q_nonsense: "should not be kept",
    isAdmin: true,
  });
  expect(answers).toEqual({ q1: "Border collie" });
});

test("a required question has to be answered", () => {
  const asked = [question({ required: true })];
  expect(checkAnswers(asked, {}).error).toContain("Breed");
  expect(checkAnswers(asked, { q_q1: "   " }).error).toContain("Breed");
  expect(checkAnswers(asked, { q_q1: "Whippet" }).error).toBeUndefined();
});

test("a list only accepts what is on the list", () => {
  const asked = [
    question({ kind: "select", options: ["Small", "Large"], required: true }),
  ];
  expect(checkAnswers(asked, { q_q1: "Small" }).answers).toEqual({
    q1: "Small",
  });
  // Typed into the form by hand, or sent straight to the endpoint.
  expect(checkAnswers(asked, { q_q1: "Enormous" }).error).toContain("choices");
});

test("a required tickbox is a consent, and unticked is not an answer", () => {
  const asked = [
    question({ kind: "checkbox", label: "I agree", required: true }),
  ];
  expect(checkAnswers(asked, {}).error).toContain("I agree");
  expect(checkAnswers(asked, { q_q1: "on" }).answers).toEqual({ q1: true });

  const optional = [question({ kind: "checkbox", label: "Send me offers" })];
  expect(checkAnswers(optional, {}).answers).toEqual({ q1: false });
});

test("an unanswered optional question is absent rather than empty", () => {
  // A record full of empty strings reads as though somebody answered nothing;
  // absent reads as not asked, which is what happened.
  expect(checkAnswers([question()], { q_q1: "" }).answers).toEqual({});
});

test("a long answer is cut rather than stored whole", () => {
  const { answers } = checkAnswers([question()], { q_q1: "x".repeat(5000) });
  expect((answers.q1 as string).length).toBe(1000);
});
