package com.yueya.config;

import org.springframework.boot.context.properties.ConfigurationProperties;
import org.springframework.boot.context.properties.bind.ConstructorBinding;
import org.springframework.boot.context.properties.bind.DefaultValue;

@ConfigurationProperties(prefix = "yueya")
public record AppProperties(
        Jwt jwt,
        @DefaultValue Auth auth,
        Worker worker,
        Oss oss,
        @DefaultValue Ai ai) {

    @ConstructorBinding
    public AppProperties {
        ai = ai != null ? ai : Ai.defaults();
    }

    /** 兼容原有测试的 4 参构造。 */
    public AppProperties(Jwt jwt, Auth auth, Worker worker, Oss oss) {
        this(jwt, auth, worker, oss, Ai.defaults());
    }

    public record Jwt(String secret, int ttlHours) {
    }

    /** 登录凭证传输加密：challengeTtlSeconds 是一次性 nonce 的有效期（秒）。 */
    public record Auth(@DefaultValue("120") int challengeTtlSeconds) {
    }

    public record Worker(String token, String taskStream) {
    }

    public record Oss(String endpoint, String bucket, String accessKeyId, String accessKeySecret,
                      int uploadExpireSeconds, int maxUploadMb, int downloadExpireSeconds) {

        public boolean configured() {
            return notBlank(endpoint) && notBlank(bucket) && notBlank(accessKeyId) && notBlank(accessKeySecret);
        }
    }

    /** 自制教辅（一词百练）AI 能力、Worker HTTP 桥接与本地存储配置。 */
    public record Ai(
            @DefaultValue("true") boolean mockFallback,
            @DefaultValue("http://127.0.0.1:8091") String workerHttpUrl,
            @DefaultValue("./data/ai-creation") String localStorageDir,
            @DefaultValue("../yueya-web/public/tts-samples") String ttsSamplesDir) {

        public static Ai defaults() {
            return new Ai(true, "http://127.0.0.1:8091", "./data/ai-creation", "../yueya-web/public/tts-samples");
        }
    }

    private static boolean notBlank(String s) {
        return s != null && !s.isBlank();
    }
}
