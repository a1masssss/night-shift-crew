import assert from "node:assert/strict";
import { test } from "node:test";
import { closestKey, editDistance } from "../src/suggest.ts";

const rootKeys = ["target", "sonar", "endTime", "limits", "sources"];
const limitKeys = ["reviseRounds", "tirionTimeoutMinutes", "tirionRetries", "gatePollSeconds"];

test("editDistance counts inserts, deletes and substitutions", () => {
  assert.equal(editDistance("", ""), 0);
  assert.equal(editDistance("", "abc"), 3);
  assert.equal(editDistance("abc", ""), 3);
  assert.equal(editDistance("limits", "limits"), 0);
  assert.equal(editDistance("limit", "limits"), 1);
  assert.equal(editDistance("limitss", "limits"), 1);
  assert.equal(editDistance("lamits", "limits"), 1);
  assert.equal(editDistance("abc", "acb"), 2);
  assert.equal(editDistance("flaw", "lawn"), 2);
  assert.equal(editDistance("kitten", "sitting"), 3);
});

test("closestKey suggests a key that differs only in case", () => {
  assert.equal(closestKey("endtime", rootKeys), "endTime");
  assert.equal(closestKey("ENDTIME", rootKeys), "endTime");
});

test("closestKey suggests a key that is one typo away", () => {
  assert.equal(closestKey("reviseRound", limitKeys), "reviseRounds");
  assert.equal(closestKey("sorces", rootKeys), "sources");
  assert.equal(closestKey("rep", ["repo", "path"]), "repo");
});

test("closestKey suggests a long key that is two typos away", () => {
  assert.equal(closestKey("tironTimeoutMinuts", limitKeys), "tirionTimeoutMinutes");
});

test("closestKey suggests nothing for a key that is far from every known one", () => {
  assert.equal(closestKey("zzzzqqqq", rootKeys), undefined);
  assert.equal(closestKey("branch", ["repo", "path"]), undefined);
});

test("closestKey suggests nothing beyond two edits, however long the key", () => {
  assert.equal(closestKey("gatePollSeco", limitKeys), undefined);
});

test("closestKey suggests nothing when the edits change half of a short key or more", () => {
  assert.equal(closestKey("ab", ["ac"]), undefined);
  assert.equal(closestKey("eu", ["us"]), undefined);
  assert.equal(closestKey("pat", ["repo"]), undefined);
  assert.equal(closestKey("", ["a"]), undefined);
});

test("closestKey suggests nothing without known keys", () => {
  assert.equal(closestKey("endtime", []), undefined);
});

test("closestKey picks the closest key, and the first of equally close ones", () => {
  assert.equal(closestKey("gatePoll", ["gatePolls2", "gatePolls"]), "gatePolls");
  assert.equal(closestKey("cat", ["bat", "hat"]), "bat");
  assert.equal(closestKey("cat", ["hat", "bat"]), "hat");
});
