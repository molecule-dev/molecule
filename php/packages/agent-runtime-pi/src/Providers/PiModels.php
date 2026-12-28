<?php

declare(strict_types=1);

namespace Molecule\Providers;

use RuntimeException;

final class PiModels
{
    /** @var array<string,array{keyEnv:string,host:string}> */
    public const array PI_PROVIDERS = [
        'anthropic' => ['keyEnv' => 'ANTHROPIC_API_KEY', 'host' => 'api.anthropic.com'],
        'openai' => ['keyEnv' => 'OPENAI_API_KEY', 'host' => 'api.openai.com'],
        'google' => ['keyEnv' => 'GEMINI_API_KEY', 'host' => 'generativelanguage.googleapis.com'],
        'xai' => ['keyEnv' => 'XAI_API_KEY', 'host' => 'api.x.ai'],
        'deepseek' => ['keyEnv' => 'DEEPSEEK_API_KEY', 'host' => 'api.deepseek.com'],
        'moonshotai' => ['keyEnv' => 'MOONSHOT_API_KEY', 'host' => 'api.moonshot.ai'],
        'minimax' => ['keyEnv' => 'MINIMAX_API_KEY', 'host' => 'api.minimax.io'],
        'openrouter' => ['keyEnv' => 'OPENROUTER_API_KEY', 'host' => 'openrouter.ai'],
    ];

    /** @var array<string,string> */
    public const array DEFAULT_MODEL_MAP = [
        'claude-fable-5-2' => 'anthropic/claude-fable-5-2',
        'claude-fable-5-1' => 'anthropic/claude-fable-5-1',
        'claude-fable-5' => 'anthropic/claude-fable-5',
        'claude-opus-5-5' => 'anthropic/claude-opus-5-5',
        'claude-opus-5' => 'anthropic/claude-opus-5',
        'claude-opus-4-8' => 'anthropic/claude-opus-4-8',
        'claude-sonnet-5-5' => 'anthropic/claude-sonnet-5-5',
        'claude-sonnet-5' => 'anthropic/claude-sonnet-5',
        'claude-opus-4-7' => 'anthropic/claude-opus-4-7',
        'claude-opus-4-6' => 'anthropic/claude-opus-4-6',
        'claude-sonnet-4-6' => 'anthropic/claude-sonnet-4-6',
        'claude-haiku-5-5' => 'anthropic/claude-haiku-5-5',
        'claude-haiku-4-5-20251001' => 'anthropic/claude-haiku-4-5-20251001',
        'claude-sonnet-5-6' => 'anthropic/claude-sonnet-5-6',
        'claude-opus-5-6' => 'anthropic/claude-opus-5-6',
        'gpt-6-astra' => 'openai/gpt-6-astra',
        'gpt-6.1-sol' => 'openai/gpt-6.1-sol',
        'gpt-6.1-terra' => 'openai/gpt-6.1-terra',
        'gpt-6.3-astra' => 'openai/gpt-6.3-astra',
        'gpt-6.3-astra-healthcare' => 'openai/gpt-6.3-astra-healthcare',
        'gpt-6.2-sol' => 'openai/gpt-6.2-sol',
        'gpt-6.2-astra' => 'openai/gpt-6.2-astra',
        'gpt-6-sol' => 'openai/gpt-6-sol',
        'gpt-6-luna' => 'openai/gpt-6-luna',
        'gpt-5.6-sol' => 'openai/gpt-5.6-sol',
        'gpt-5.6-terra' => 'openai/gpt-5.6-terra',
        'gpt-5.6-luna' => 'openai/gpt-5.6-luna',
        'gpt-5.5' => 'openai/gpt-5.5',
        'gpt-5.4' => 'openai/gpt-5.4',
        'gpt-5.4-mini' => 'openai/gpt-5.4-mini',
        'gemini-helium' => 'google/gemini-helium',
        'gemini-4-hydrogen' => 'google/gemini-4-hydrogen',
        'gemini-4-carbon' => 'google/gemini-4-carbon',
        'gemini-4-argon' => 'google/gemini-4-argon',
        'gemini-4-neon' => 'google/gemini-4-neon',
        'gemini-3.8-flash' => 'google/gemini-3.8-flash',
        'gemini-3.7-flash' => 'google/gemini-3.7-flash',
        'gemini-3.6-flash' => 'google/gemini-3.6-flash',
        'gemini-3.5-flash' => 'google/gemini-3.5-flash',
        'gemini-3.1-pro-preview' => 'google/gemini-3.1-pro-preview',
        'grok-4.7' => 'xai/grok-4.7',
        'grok-4.6' => 'xai/grok-4.6',
        'grok-4.5' => 'xai/grok-4.5',
        'grok-4.3' => 'xai/grok-4.3',
        'deepseek-v4-pro' => 'deepseek/deepseek-v4-pro',
        'deepseek-flash' => 'deepseek/deepseek-flash',
        'deepseek-v4-flash' => 'deepseek/deepseek-v4-flash',
        'deepseek-v4-flash-vision-exp' => 'deepseek/deepseek-v4-flash-vision-exp',
        'kimi-k3' => 'moonshotai/kimi-k3',
        'kimi-k3.1-pro-highspeed' => 'moonshotai/kimi-k3.1-pro-highspeed',
        'kimi-k3.1-pro' => 'moonshotai/kimi-k3.1-pro',
        'kimi-k3.2-flash' => 'moonshotai/kimi-k3.2-flash',
        'kimi-k2.7-code' => 'moonshotai/kimi-k2.7-code',
        'kimi-k2.6' => 'moonshotai/kimi-k2.6',
        'minimax-m3' => 'minimax/MiniMax-M3',
        'minimax-m3.1-flash' => 'minimax/MiniMax-M3.1-Flash',
        'minimax-m4' => 'minimax/MiniMax-M4',
        'minimax-m2.7' => 'minimax/MiniMax-M2.7',
    ];

    /**
     * @param  array<string,string>  $modelMap
     * @param  array<string,array{keyEnv:string,host:string}>  $providers
     * @return array{provider:string,model:string,qualified:string,access:array{keyEnv:string,host:string}}
     */
    public static function resolvePiModel(string $id, array $modelMap = self::DEFAULT_MODEL_MAP, array $providers = self::PI_PROVIDERS): array
    {
        $qualified = $modelMap[$id] ?? $id;
        $slash = strpos($qualified, '/');
        if ($slash === false || $slash <= 0 || $slash === strlen($qualified) - 1) {
            throw new RuntimeException("Model \"{$id}\" has no Pi mapping. Pass a fully qualified Pi id (\"provider/id\") or add it to the runtime's modelMap — a bare id would be fuzzy-matched by Pi and could select a different model.");
        }
        $provider = substr($qualified, 0, $slash);
        $access = $providers[$provider] ?? null;
        if ($access === null) {
            throw new RuntimeException("Pi provider \"{$provider}\" (model \"{$qualified}\") is not configured: add it to the runtime's providers with its key env var and API host.");
        }

        return [
            'provider' => $provider,
            'model' => substr($qualified, $slash + 1),
            'qualified' => $qualified,
            'access' => $access,
        ];
    }
}
