using System.Security.Cryptography;
using System.Text;

namespace Utano.API.Filters;

public class ApiKeyMiddleware(RequestDelegate next, IConfiguration configuration)
{
    private const string HeaderName = "X-Api-Key";

    public async Task InvokeAsync(HttpContext context)
    {
        // The platform app has its own credential. Never let the legacy setup/admin
        // key or a clinic's bearer token grant access to platform-wide data.
        if (context.Request.Path.StartsWithSegments("/api/admin/platform",
                StringComparison.OrdinalIgnoreCase))
        {
            var expected = configuration["PlatformAdmin:ApiKey"];
            var legacyKey = configuration["ApiKey"];
            if (string.IsNullOrWhiteSpace(expected) || expected.Length < 32 ||
                (!string.IsNullOrEmpty(legacyKey) && Matches(legacyKey, expected)))
            {
                context.Response.StatusCode = StatusCodes.Status503ServiceUnavailable;
                await context.Response.WriteAsync("Platform administration is not configured.");
                return;
            }
            if (!context.Request.Headers.TryGetValue("X-Platform-Api-Key", out var provided) ||
                provided.Count != 1 || !Matches(expected, provided.ToString()))
            {
                context.Response.StatusCode = StatusCodes.Status401Unauthorized;
                await context.Response.WriteAsync("Platform authentication required.");
                return;
            }
        }
        else if (context.Request.Path.StartsWithSegments("/api/auth/setup",
                StringComparison.OrdinalIgnoreCase) ||
            context.Request.Path.StartsWithSegments("/api/admin",
                StringComparison.OrdinalIgnoreCase))
        {
            var expectedKey = configuration["ApiKey"];

            if (string.IsNullOrWhiteSpace(expectedKey))
            {
                context.Response.StatusCode = StatusCodes.Status503ServiceUnavailable;
                await context.Response.WriteAsync("Setup endpoint is not configured.");
                return;
            }

            if (!context.Request.Headers.TryGetValue(HeaderName, out var providedKey)
                || providedKey.Count != 1 || !Matches(expectedKey, providedKey.ToString()))
            {
                context.Response.StatusCode = StatusCodes.Status401Unauthorized;
                await context.Response.WriteAsync("Invalid or missing API key.");
                return;
            }
        }

        await next(context);
    }

    private static bool Matches(string expected, string provided) =>
        CryptographicOperations.FixedTimeEquals(
            SHA256.HashData(Encoding.UTF8.GetBytes(expected)),
            SHA256.HashData(Encoding.UTF8.GetBytes(provided)));
}
