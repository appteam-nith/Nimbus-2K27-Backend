
const errorHandler = (err, req, res, next) => {
    const isInvalidJson =
        err instanceof SyntaxError && err.status === 400 && "body" in err;
    const statusCode = isInvalidJson ? 400 : err.statusCode || 500;
    const message = isInvalidJson
        ? "Invalid JSON payload"
        : err.type === "entity.too.large"
            ? `This is too large. The limit is ${Math.floor(err.limit / 1024)} KB`
            : err.statusCode
            ? err.message
            : "Internal Server Error";

    if (statusCode >= 500) {
        console.error(err.stack);
    }

    const code = isInvalidJson
        ? "INVALID_JSON"
        : err.statusCode && typeof err.code === "string"
            ? err.code
            : undefined;
    const payload = {
        success: false,
        ...(code ? { code } : {}),
        message,
    };

    if (Array.isArray(err.errors) && err.errors.length > 0) {
        payload.errors = err.errors;
    }

    res.status(statusCode).json(payload);
};

export default errorHandler;
