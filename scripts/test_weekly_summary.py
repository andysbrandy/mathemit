import os
import tempfile
import unittest
from pathlib import Path
from unittest.mock import Mock, patch

import weekly_summary as weekly


class WeeklyTests(unittest.TestCase):
    def test_openrouter_free_success(self):
        response = Mock(ok=True)
        response.json.return_value = {'choices': [{'message': {'content': 'Bericht'}}]}
        with patch.dict(os.environ, {'OPENROUTER_API_KEY': 'fake'}), patch.object(weekly.requests, 'post', return_value=response) as post:
            self.assertEqual(weekly.openrouter_query('test'), 'Bericht')
        self.assertEqual(post.call_args.kwargs['json']['model'], 'openrouter/free')

    def test_missing_key_and_invalid_response(self):
        with patch.dict(os.environ, {}, clear=True):
            self.assertIsNone(weekly.openrouter_query('test'))
        response = Mock(ok=True, text='OK')
        response.json.side_effect = ValueError('bad json')
        with patch.dict(os.environ, {'OPENROUTER_API_KEY': 'fake'}), patch.object(weekly.requests, 'post', return_value=response), patch('time.sleep'):
            self.assertIsNone(weekly.openrouter_query('test'))

    def test_empty_response_retries_without_exposing_payload(self):
        response = Mock(ok=True)
        response.json.return_value = {'choices': [{'message': {'content': None}, 'finish_reason': 'length'}], 'private': 'do-not-log'}
        with patch.dict(os.environ, {'OPENROUTER_API_KEY': 'fake'}), patch.object(weekly.requests, 'post', return_value=response) as post, patch('time.sleep'), patch('builtins.print') as output:
            self.assertIsNone(weekly.openrouter_query('test'))
        self.assertEqual(post.call_count, 2)
        self.assertEqual([call.kwargs['json']['max_tokens'] for call in post.call_args_list], [4000, 8000])
        logs = str(output.call_args_list)
        self.assertIn('finish_reason=length', logs)
        self.assertNotIn('do-not-log', logs)

    def test_http_unauthorized_does_not_retry_or_log_body(self):
        response = Mock(ok=False, status_code=401, text='secret response')
        with patch.dict(os.environ, {'OPENROUTER_API_KEY': 'fake'}), patch.object(weekly.requests, 'post', return_value=response) as post, patch('builtins.print') as output:
            self.assertIsNone(weekly.openrouter_query('test'))
        self.assertEqual(post.call_count, 1)
        self.assertNotIn('secret response', str(output.call_args_list))

    def test_truncated_text_is_not_accepted(self):
        response = Mock(ok=True)
        response.json.return_value = {'model': 'example/free', 'usage': {'completion_tokens': 4000}, 'choices': [{'message': {'content': 'unvollständig'}, 'finish_reason': 'length'}]}
        with patch.dict(os.environ, {'OPENROUTER_API_KEY': 'fake'}), patch.object(weekly.requests, 'post', return_value=response), patch('time.sleep'):
            self.assertIsNone(weekly.openrouter_query('test'))

    def test_existing_success_report_not_overwritten_by_fallback(self):
        with tempfile.TemporaryDirectory() as temp:
            old = os.getcwd()
            try:
                os.chdir(temp)
                today = weekly.datetime.date.today().isocalendar()
                path = Path('feedback') / f'{today[0]}-W{today[1]:02d}_summary.md'
                path.parent.mkdir()
                path.write_text('Bestehender Bericht', encoding='utf-8')
                with patch.object(weekly, 'gh_get', return_value=[]), patch.object(weekly, 'openrouter_query', return_value=None):
                    weekly.main()
                self.assertEqual(path.read_text(encoding='utf-8'), 'Bestehender Bericht')
            finally:
                os.chdir(old)

    def test_assignment_failure_is_nonfatal(self):
        response = Mock(ok=False, status_code=403)
        issue = {'number': 25, 'assignees': []}
        with patch.object(weekly, 'REPO', 'owner/repo'), patch.object(weekly, 'GH_TOKEN', 'fake'), patch.object(weekly.requests, 'post', return_value=response):
            self.assertEqual(weekly.ensure_assignee(issue), issue)

    def test_fallback_zero_and_pagination(self):
        with tempfile.TemporaryDirectory() as temp:
            old = os.getcwd()
            try:
                os.chdir(temp)
                first = [{'title': 'other'}] * 100
                with patch.object(weekly, 'gh_get', side_effect=[first, []]) as get, patch.object(weekly, 'openrouter_query', return_value=None):
                    weekly.main()
                self.assertEqual(get.call_count, 2)
                text = next(Path('feedback').glob('*.md')).read_text(encoding='utf-8')
                self.assertIn('Feedback-Issues: 0', text)
                self.assertIn('Ohne KI-Auswertung', text)
            finally:
                os.chdir(old)

    def test_existing_issue_avoids_mail_and_issue(self):
        with tempfile.TemporaryDirectory() as temp:
            old = os.getcwd()
            try:
                os.chdir(temp)
                today = weekly.datetime.date.today().isocalendar()
                path = Path('feedback') / f'{today[0]}-W{today[1]:02d}_summary.md'
                path.parent.mkdir()
                path.write_text('Bericht', encoding='utf-8')
                with patch.object(weekly, 'gh_get', return_value=[{'title': f'📊 Wochenbericht {today[0]}-W{today[1]:02d} – alt'}]), patch.object(weekly.requests, 'post') as post:
                    weekly.notify()
                    post.assert_not_called()
            finally:
                os.chdir(old)


if __name__ == '__main__':
    unittest.main()