"""Local service credentials. Never send secrets in URLs or log them."""
import os
import secrets
import hmac
import stat
from pathlib import Path


class SecretUnavailable(Exception):
    """A *_FILE secret is configured but cannot be read."""


def read_secret(name):
    """Value of NAME_FILE (preferred) or NAME. An unreadable file raises
    SecretUnavailable so callers can report it without stopping other work."""
    path = os.getenv(name + '_FILE', '').strip()
    if path:
        try:
            return Path(path).read_text().strip()
        except OSError as error:
            raise SecretUnavailable(f'{name}_FILE could not be read') from error
    return os.getenv(name, '').strip()


def service_token(directory):
    supplied = read_secret('YLTE_TOKEN')
    if supplied:
        if len(supplied) < 32:
            raise RuntimeError('YLTE_TOKEN must have at least 32 characters')
        return supplied
    path = directory / 'service-token'
    try:
        fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
    except FileExistsError:
        pass
    else:
        with os.fdopen(fd, 'w') as f:
            f.write(secrets.token_urlsafe(48) + '\n')
    if path.is_symlink() or not stat.S_ISREG(path.stat().st_mode) or path.stat().st_mode & 0o077:
        raise RuntimeError('Token file must be a regular private file (0600)')
    token = path.read_text().strip()
    if len(token) < 32:
        raise RuntimeError('Invalid service token file')
    return token


def authorized(header, token):
    if not isinstance(header, str) or not token:
        return False
    scheme, _, value = header.partition(' ')
    return scheme.lower() == 'bearer' and hmac.compare_digest(value.encode(), token.encode())
