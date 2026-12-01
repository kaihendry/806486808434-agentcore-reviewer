import unittest

from verdict import read_verdict


def reply(text, stop="end_turn"):
    return {"stopReason": stop, "output": {"message": {"content": [{"text": text}]}}}


class ReadVerdict(unittest.TestCase):
    def test_a_genuine_hold_is_a_verdict(self):
        fenced = '\x60\x60\x60json\n{"decision": "hold", "summary": " Page 2 repeats the cursor. ", "flow": ["a", "b"]}\n\x60\x60\x60'
        self.assertEqual(read_verdict(reply(fenced)),
                         {"decision": "hold", "summary": "Page 2 repeats the cursor.", "flow": ["a", "b"]})

    def test_unusable_output_is_an_error_not_a_hold(self):
        for result, error in [
            (reply('{"decision": "hold"', "max_tokens"), "stop reason max_tokens"),
            (reply("I would hold this change."), "malformed JSON"),
            (reply('["hold"]'), "invalid verdict schema"),
            (reply('{"decision": "reject", "summary": "Bad."}'), "invalid verdict schema"),
            (reply('{"decision": "hold", "summary": "  "}'), "invalid verdict schema"),
        ]:
            with self.subTest(error=error):
                self.assertEqual(read_verdict(result), {"error": error})


if __name__ == "__main__":
    unittest.main()
