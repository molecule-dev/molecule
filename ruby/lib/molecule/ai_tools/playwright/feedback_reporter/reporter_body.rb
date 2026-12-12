# frozen_string_literal: true

Molecule::Core::AiTools::Playwright::FeedbackReporter.const_set(:REPORTER_JS, <<~'JS')

  const fs = require('node:fs');
  module.exports = class FeedbackReporter {
    began = performance.now();
    starts = new Map();
    onTestBegin(test) { this.starts.set(test.id, performance.now() - this.began); }
    onBegin(config, suite) {
      if (!process.env.MOL_TEST_FEEDBACK_EVENTS) return;
      this.began = performance.now();
      const serial = [];
      const walk = (s) => { if (s._parallelMode === 'serial') { serial.push(s.allTests().map((t) => t.id)); return; } s.suites.forEach(walk); };
      walk(suite);
      fs.appendFileSync(process.env.MOL_TEST_FEEDBACK_EVENTS, JSON.stringify({selected: suite.allTests().map((t) => t.id), serial}) + '\n');
    }
    onTestEnd(test, result) {
      if (!process.env.MOL_TEST_FEEDBACK_EVENTS) return;
      const timing = this.starts.has(test.id) ? {startedAfterMs: this.starts.get(test.id)} : {};
      if (result.status !== 'skipped' && result.status === test.expectedStatus) {
        fs.appendFileSync(process.env.MOL_TEST_FEEDBACK_EVENTS, JSON.stringify({id: test.id, passed: true, ...timing}) + '\n');
        return;
      }
      if (result.status === 'skipped') {
        fs.appendFileSync(process.env.MOL_TEST_FEEDBACK_EVENTS, JSON.stringify({id: test.id, skipped: true, ...timing}) + '\n');
        return;
      }
      if (result.status === test.expectedStatus || !['failed','timedOut'].includes(result.status)) return;
      const errors = result.errors || [];
      const error = errors.map(e => e.message || '').join('\n');
      const location = [...errors].reverse().find(e => e.location)?.location || test.location;
      const attachment = result.attachments.find(a => a.name === 'error-context' && a.path);
      let rendered;
      if (attachment) try {
        const text = fs.readFileSync(attachment.path, 'utf8');
        const fence = String.fromCharCode(96).repeat(3);
        const yaml = text.split(fence + 'yaml\n')[1];
        if (yaml) rendered = yaml.split(fence)[0].trim().slice(0, 2000);
        else {
          const section = text.split('# Page snapshot')[1];
          if (section) rendered = section.split(fence)[1]?.split('\n').slice(1).join('\n').trim().slice(0, 2000);
        }
      } catch {}
      fs.appendFileSync(process.env.MOL_TEST_FEEDBACK_EVENTS,
        JSON.stringify({id: test.id, ...timing, spec: location.file, line: location.line, error: error.slice(0, 6000), rendered}) + '\n');
    }
  };
JS
