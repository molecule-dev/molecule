<?php

declare(strict_types=1);

namespace Molecule\Tests;

use Molecule\Utilities\QuizGrading;
use Molecule\Utilities\QuizSchema;
use PHPUnit\Framework\TestCase;
use Symfony\Component\Process\Process;

final class QuizContractTest extends TestCase
{
    public function test_published_quiz_contract(): void
    {
        $output = (new Process(['node', __DIR__.'/published/quiz.mjs']))->mustRun()->getOutput();
        $reference = json_decode($output, true, flags: JSON_THROW_ON_ERROR);
        self::assertNotEmpty($reference['grades']);
        foreach ($reference['grades'] as $case) {
            $result = QuizGrading::gradeAnswer($case['question'], $case['answer'], $case['options']);
            $expected = $case['expected'];
            $expected['points_earned'] = (float) $expected['points_earned'];
            self::assertSame($expected, $result);
        }
        foreach ($reference['schemas'] as $case) {
            $result = (new QuizSchema($case['name']))->safeParse($case['input']);
            self::assertSame($case['valid'], $result['success'], json_encode($case, JSON_THROW_ON_ERROR));
            if ($result['success']) {
                self::assertSame($case['input'], $result['data']);
            }
        }
        foreach ($reference['normalized'] as $case) {
            self::assertSame($case['result'], QuizGrading::normalizeText($case['text'], $case['options']));
        }
        foreach ($reference['distances'] as [$a,$b,$expected]) {
            self::assertSame($expected, QuizGrading::editDistance($a, $b));
        }
    }
}
