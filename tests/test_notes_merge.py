"""How the browser combines trip notes edits (the plain functions in app.js)."""

import json
import re
import shutil
import subprocess
import unittest
from pathlib import Path

APP = Path(__file__).resolve().parent.parent / "static" / "app.js"


@unittest.skipUnless(shutil.which("node"), "needs Node.js")
class NotesMergeTest(unittest.TestCase):
    def run_js(self, function, cases):
        code = re.search(
            r"// trip-notes merge: start.*?\n(.*?)// trip-notes merge: end",
            APP.read_text(),
            re.S,
        )[1]
        code += f"\nconsole.log(JSON.stringify({json.dumps(cases)}.map((c) => {function}(...c))));"
        out = subprocess.run(
            ["node", "-e", code], capture_output=True, text=True, check=True
        )
        return json.loads(out.stdout)

    def test_combining(self):
        cases = {
            # (where both started, mine, theirs): combined, or None to ask
            ("a", "a", "b"): "b",
            ("a", "ab", "a"): "ab",
            ("Milk\n", "Milk\nTea\n", "Milk\nEggs\n"): "Milk\nTea\nEggs\n",
            ("Milk", "Milk\nTea", "Milk\nEggs"): "Milk\nTea\nEggs",
            # An unfinished last line of mine doesn't run into their text.
            ("Milk\n", "Milk\nTe", "Milk\nEggs"): "Milk\nTe\nEggs",
            ("", "mine", "theirs"): "mine\ntheirs",
            # They finished a line I left alone.
            ("Buy milk", "To do\nBuy milk", "Buy milk and eggs"): "To do\n"
            "Buy milk and eggs",
            # My deletion stays.
            ("one\ntwo\n", "one\n", "one\ntwo\nthree\n"): "one\nthree\n",
            # The same draft, further along.
            ("a\n", "a\nhello world", "a\nhello"): "a\nhello world",
            # They changed or removed existing text while I typed.
            ("one\ntwo", "one\ntwo\nthree", "ONE\ntwo"): None,
            ("one\ntwo", "one\ntwo\nthree", "one"): None,
            ("one", "", "two"): None,
        }
        got = self.run_js("combineNotes", [list(c) for c in cases])
        self.assertEqual(dict(zip(cases, got)), cases)

    def test_keeping_both_loses_no_line(self):
        cases = [
            ["a\nmine\nz", "a\ntheirs\nz"],
            ["a\nb\nc\nnew end", "a\nB2\nc"],
            ["", "theirs"],
            ["x\n" * 1500 + "mine", "y\n" * 1500 + "theirs"],
        ]
        got = self.run_js("keepBothNotes", cases)
        self.assertEqual(got[0], "a\ntheirs\nmine\nz")
        self.assertEqual(got[1], "a\nB2\nb\nc\nnew end")
        for (mine, theirs), both in zip(cases, got):
            for version in (mine, theirs):
                lines = iter(both.split("\n"))
                # Every line is still there, in the same order.
                self.assertTrue(all(x in lines for x in version.split("\n")))

    def test_cursor_stays_with_its_text(self):
        self.assertEqual(
            self.run_js(
                "movedCursor",
                [
                    ["hello", "hello there", 5],
                    ["hello", "oh hello", 2],
                    ["abcd", "abXcd", 4],
                    ["abcd", "", 3],
                ],
            ),
            [5, 5, 5, 0],
        )


if __name__ == "__main__":
    unittest.main()
