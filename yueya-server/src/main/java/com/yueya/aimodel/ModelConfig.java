package com.yueya.aimodel;

import jakarta.validation.constraints.NotBlank;
import jakarta.validation.constraints.NotNull;
import jakarta.validation.constraints.Size;

public final class ModelConfig {
    private ModelConfig() {}

    public enum Capability { LLM, IMAGE, TTS, ASR }
    public enum Protocol { OPENAI, SILICONFLOW, REGISTERED }

    public record ProviderInput(@NotBlank @Size(max = 100) String name,
                                @NotBlank @Size(max = 512) String baseUrl,
                                @Size(max = 4096) String apiKey, @NotNull Boolean enabled) {
        @Override public String toString() { return "供应商配置（凭据已隐藏）"; }
    }
    public record ModelInput(@NotBlank String providerId, @NotBlank @Size(max = 100) String name,
                             @NotBlank @Size(max = 200) String modelCode, @NotNull Capability capability,
                             @NotNull Protocol protocol, @NotNull Boolean enabled, boolean makeDefault) {}
    public record Provider(String id, String name, String baseUrl, boolean enabled) {}
    public record Model(String id, String providerId, String name, String modelCode, Capability capability,
                        Protocol protocol, boolean enabled, boolean defaultModel) {}
    public record Option(String id, String name, String providerName, Capability capability, boolean defaultModel) {}
    public record Catalog(java.util.List<Provider> providers, java.util.List<Model> models) {}
    public record Connection(String baseUrl, String apiKey, String model, Protocol protocol) {
        @Override public String toString() { return "模型连接（凭据已隐藏）"; }
    }
}
