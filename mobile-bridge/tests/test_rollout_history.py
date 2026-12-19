"""Saved-history projection tests using only synthetic desktop rollouts."""
import copy
import json
import tempfile
import unittest
from pathlib import Path

from bridge.features.sessions.model import normalize_state
from bridge.features.sessions.store import SessionStore
from bridge.features.sessions.timeline import Timeline


AGENTS = '# AGENTS.md instructions\n<INSTRUCTIONS>Example preferences</INSTRUCTIONS>'
ENVIRONMENT = '<environment_context>\n<cwd>C:\\example</cwd>\n</environment_context>'


def message(content, kinds=None, provenance=None):
    payload = {'type': 'message', 'role': 'user', 'content': content}
    if kinds is not None:
        payload['internal_chat_message_metadata_passthrough'] = {
            'content_item_kinds': kinds,
            'content_item_metadata': [{'provenance': value} for value in provenance],
        }
    return {'type': 'response_item', 'payload': payload}


def text(value):
    return {'type': 'input_text', 'text': value}


class RolloutHistoryTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.home = Path(temporary.name)
        self.path = self.home / 'sessions' / 'synthetic.jsonl'
        self.path.parent.mkdir()
        self.store = SessionStore(self.home)
        self.meta = {'rollout_path': str(self.path), 'cwd': str(self.home),
                     'title': 'Synthetic chat', 'model_provider': 'test-provider'}

    def history(self, records, turn_limit=None):
        body = [
            {'type': 'event_msg', 'payload': {'type': 'task_started', 'turn_id': 'turn-1'}},
            *records,
            {'type': 'event_msg', 'payload': {'type': 'task_complete', 'turn_id': 'turn-1'}},
        ]
        original = ('\n'.join(json.dumps(row) for row in body) + '\n').encode()
        self.path.write_bytes(original)
        state = self.store._history('synthetic-chat', self.meta, turn_limit)
        self.assertEqual(self.path.read_bytes(), original)
        view = normalize_state(state, connected=False)
        view['sequence'] = 1
        timeline = Timeline()
        timeline.update(view)
        return state, timeline.rows

    def test_native_context_is_absent_from_phone_history_and_cache(self):
        context = message([text(AGENTS), text(ENVIRONMENT)],
                          ['agents_md.instructions', 'environments.environment_context'],
                          [{'type': 'agents_md'}, {'type': 'harness', 'hook': False}])
        request = message([text('hello')],
                          ['user.text'], [{'type': 'user'}])
        answer = {'type': 'response_item', 'payload': {
            'type': 'message', 'role': 'assistant',
            'content': [{'type': 'output_text', 'text': 'Example personalized answer'}]}}
        state, rows = self.history([context, request, answer], turn_limit=1)
        self.assertEqual([(row['role'], row['text']) for row in rows],
                         [('user', 'hello'), ('assistant', 'Example personalized answer')])
        self.assertEqual(self.store._history('synthetic-chat', self.meta, 1), state)
        self.assertNotIn('Example preferences', json.dumps(state))
        self.assertNotIn('environment_context', json.dumps(state))

    def test_mixed_context_and_real_input_preserve_text_and_image(self):
        image = {'type': 'input_image', 'image_url': 'data:image/png;base64,ZmFrZQ=='}
        mixed = message([text(ENVIRONMENT), text('Check this image'), image],
                        ['environments.environment_context', 'user.text', 'user.image'],
                        [{'type': 'harness', 'hook': False}, {'type': 'user'}, {'type': 'user'}])
        state, rows = self.history([mixed])
        self.assertEqual(state['turns'][0]['items'][0]['content'], [text('Check this image'), image])
        self.assertEqual(len(rows), 1)
        self.assertEqual(rows[0]['text'], 'Check this image')
        self.assertEqual(rows[0]['attachments'][0]['type'], 'input_image')

    def test_user_authored_tags_and_agents_text_are_preserved_exactly(self):
        values = ['</environment_context>', ENVIRONMENT, AGENTS,
                  'Please explain <environment_context> and </environment_context>.']
        records = [message([text(value)], ['user.text'], [{'type': 'user'}])
                   for value in values]
        _, rows = self.history(records)
        self.assertEqual([row['text'] for row in rows], values)

    def test_legacy_rollouts_without_metadata_preserve_content(self):
        values = [ENVIRONMENT, AGENTS, '</environment_context>']
        _, rows = self.history([message([text(value)]) for value in values])
        self.assertEqual([row['text'] for row in rows], values)

    def test_kind_and_provenance_must_both_identify_native_context(self):
        records = [
            message([text(ENVIRONMENT)], ['environments.environment_context'], [{'type': 'user'}]),
            message([text(AGENTS)], ['agents_md.instructions'], [{'type': 'user'}]),
            message([text(ENVIRONMENT)], ['user.text'], [{'type': 'harness', 'hook': False}]),
            message([text(ENVIRONMENT)], ['environments.environment_context'],
                    [{'type': 'harness', 'hook': True}]),
        ]
        _, rows = self.history(records)
        self.assertEqual([row['text'] for row in rows],
                         [ENVIRONMENT, AGENTS, ENVIRONMENT, ENVIRONMENT])

    def test_malformed_or_misaligned_metadata_never_hides_input(self):
        valid = message([text(ENVIRONMENT)], ['environments.environment_context'],
                        [{'type': 'harness', 'hook': False}])
        invalid_values = [
            None, [], {},
            {'content_item_kinds': [], 'content_item_metadata': []},
            {'content_item_kinds': ['environments.environment_context'], 'content_item_metadata': []},
            {'content_item_kinds': 'environments.environment_context', 'content_item_metadata': [{}]},
            {'content_item_kinds': ['environments.environment_context'], 'content_item_metadata': [None]},
            {'content_item_kinds': ['environments.environment_context'],
             'content_item_metadata': [{'provenance': 'harness'}]},
        ]
        records = []
        for value in invalid_values:
            record = copy.deepcopy(valid)
            record['payload']['internal_chat_message_metadata_passthrough'] = value
            records.append(record)
        _, rows = self.history(records)
        self.assertEqual([row['text'] for row in rows], [ENVIRONMENT] * len(records))

    def test_unknown_context_kinds_and_assistant_output_are_not_filtered(self):
        unknown = message([text(ENVIRONMENT)], ['future.context'],
                          [{'type': 'harness', 'hook': False}])
        assistant = message([text(ENVIRONMENT)], ['environments.environment_context'],
                            [{'type': 'harness', 'hook': False}])
        assistant['payload']['role'] = 'assistant'
        _, rows = self.history([unknown, assistant])
        self.assertEqual([(row['role'], row['text']) for row in rows],
                         [('user', ENVIRONMENT), ('assistant', ENVIRONMENT)])


if __name__ == '__main__':
    unittest.main()
