package com.yueya.config;

import org.springframework.boot.context.properties.ConfigurationProperties;
import org.springframework.boot.context.properties.bind.DefaultValue;

@ConfigurationProperties(prefix = "yueya")
public record AppProperties(Jwt jwt, @DefaultValue Auth auth, Worker worker, Oss oss) {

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

        private static boolean notBlank(String s) {
            return s != null && !s.isBlank();
        }
    }
}
