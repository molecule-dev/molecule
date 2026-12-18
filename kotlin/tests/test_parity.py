"""Contract checks for the parity gate. Run from kotlin/ with unittest discovery."""

import json
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from scripts import parity


class EvidenceGateTest(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.root = Path(directory.name)
        self.here = self.root / "kotlin"
        self.package = self.root / "packages/app/core/demo"
        self.package.mkdir(parents=True)
        self.name = "@molecule/app-demo"
        self.source = "src/commonMain/kotlin/Demo.kt"
        self.test = ("dev.molecule.DemoTest", "actualContract")
        (self.here / self.source).parent.mkdir(parents=True)
        (self.here / self.source).write_text("class Demo")
        self.save(self.root / "package.json", {"workspaces": ["packages/app/core/*"]})
        self.save(self.package / "package.json", {"name": self.name, "version": "1.0"})
        self.claim = dict(status="verified", sourceSha256=parity.digest(self.package),
                          implementation=[self.source],
                          evidence=[{"class": self.test[0], "case": self.test[1]}])
        context = patch.multiple(parity, ROOT=self.root, HERE=self.here,
                                 SOURCE_ROOTS=(self.here / "src/commonMain/kotlin",))
        context.start()
        self.addCleanup(context.stop)

    def save(self, path, value):
        path.write_text(json.dumps(value), encoding="utf-8")

    def check(self, passed):
        self.save(self.here / "parity-evidence.json", {self.name: self.claim})
        return parity.inventory(passed, True)["packages"][self.name]["status"]

    def test_repeated_paths_and_test_cases_are_rejected(self):
        for field in ("implementation", "evidence"):
            with self.subTest(field=field):
                self.claim[field].append(self.claim[field][0])
                with self.assertRaisesRegex(ValueError, "duplicate " + field):
                    self.check({self.test})
                self.claim[field].pop()

    def test_inventory_and_source_drift(self):
        self.assertEqual(self.check({self.test}), "verified")
        # Pure release version bumps, devDependencies bumps, and internal @molecule/* pin bumps do not change source semantics.
        self.save(
            self.package / "package.json",
            {
                "name": self.name,
                "version": "1.1.0",
                "dependencies": {"@molecule/app-i18n": "1.2.3"},
                "devDependencies": {"vite": "8.3.5"},
            },
        )
        self.claim["sourceSha256"] = parity.digest(self.package)
        self.save(
            self.package / "package.json",
            {
                "name": self.name,
                "version": "1.2.0",
                "dependencies": {"@molecule/app-i18n": "1.2.4"},
                "devDependencies": {"vite": "8.3.8", "vitest": "4.2.0"},
            },
        )
        self.assertEqual(self.check({self.test}), "verified")
        (self.package / "src").mkdir()
        (self.package / "src/index.ts").write_text("export const changed = true")
        with self.assertRaisesRegex(ValueError, "outdated evidence"):
            self.check({self.test})

    def test_cannot_use_tests_or_files_outside_production_sources(self):
        for file in ("src/jvmTest/kotlin/Test.kt", "../other.kt", "src/commonMain/kotlin/helper.txt"):
            target = self.here / file
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_text("test")
            self.claim["implementation"] = [file]
            with self.assertRaisesRegex(ValueError, "missing implementation"):
                self.check({self.test})

    def test_only_a_passing_named_case_can_verify_a_claim(self):
        report = self.root / "TEST-Demo.xml"
        for state in ("passed", "skipped", "failure", "error"):
            outcome = "" if state == "passed" else f"<{state}/>"
            report.write_text(
                f'<testsuite tests="2" errors="{int(state == "error")}" '
                f'failures="{int(state == "failure")}">'
                '<testcase classname="dev.molecule.Other" name="unrelated"/>'
                f'<testcase classname="{self.test[0]}" name="{self.test[1]}[jvm]">'
                f'{outcome}</testcase></testsuite>'
            )
            if state == "passed":
                self.assertEqual(self.check(parity.passing_cases(self.root)), "verified")
            else:
                with self.assertRaises(ValueError):
                    self.check(parity.passing_cases(self.root))
        with self.assertRaises(ValueError):
            self.check(None)

    def test_browser_claim_requires_a_real_browser_result(self):
        self.claim["evidence"][0]["target"] = "wasmJs"
        with self.assertRaisesRegex(ValueError, "no passing result"):
            self.check({self.test})
        report = self.root / "TEST-Demo.xml"
        for target in ("jvm", "wasmJs, node", "wasmJs, browser, ChromeHeadless124.0, Linux"):
            report.write_text(
                '<testsuite tests="1" errors="0" failures="0">'
                f'<testcase classname="{self.test[0]}" name="{self.test[1]}[{target}]"/>'
                '</testsuite>'
            )
            if "browser" in target:
                self.assertEqual(self.check(parity.passing_cases(self.root, web=True)), "verified")
            else:
                with self.assertRaisesRegex(ValueError, "No passing tests"):
                    parity.passing_cases(self.root, web=True)
