(() => {
  const token = new URLSearchParams(window.location.search).get('token') || '';
  const form = document.querySelector('#resetPasswordForm');
  const status = document.querySelector('#resetPasswordStatus');
  const button = form.querySelector('button[type="submit"]');
  if (!token) {
    form.classList.add('hidden');
    status.textContent = 'This reset link is missing or invalid. Ask your administrator for a new one.';
  }
  form.addEventListener('submit', async event => {
    event.preventDefault();
    const password = form.elements.password.value;
    if (password !== form.elements.confirmation.value) {
      status.textContent = 'The passwords do not match.';
      return;
    }
    button.disabled = true;
    status.textContent = 'Updating your password…';
    try {
      const response = await fetch('/api/auth/password-reset/complete', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token, password })
      });
      const result = await response.json().catch(() => ({}));
      if (!response.ok) throw new Error(result.error?.message || 'The reset link could not be used.');
      form.reset();
      form.classList.add('hidden');
      status.textContent = 'Password updated. You can now sign in to Waka Express.';
      const link = document.createElement('a');
      link.href = '/';
      link.textContent = 'Go to sign in';
      link.className = 'text-button';
      status.append(' ');
      status.append(link);
    } catch (error) {
      status.textContent = error.message;
      button.disabled = false;
    }
  });
})();
