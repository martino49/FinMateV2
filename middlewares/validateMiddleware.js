const { validationResult } = require('express-validator');

const handleValidationErrors = (req, res, next) => {
  const errors = validationResult(req);

  if (!errors.isEmpty()) {
    const errorMessages = errors.array().map(error => error.msg);

    if (req.xhr || req.headers.accept?.includes('application/json')) {
      return res.status(400).json({
        success: false,
        message: 'Validation failed',
        errors: errorMessages
      });
    }

    // No flash middleware is installed: send the visitor back with the message
    // in the query string, which is what the pages read.
    try {
      const back = new URL(req.headers.referer || '/', `${req.protocol}://${req.get('host')}`);
      back.searchParams.set('error', errorMessages[0]);
      return res.redirect(back.pathname + back.search);
    } catch {
      return res.redirect('/?error=' + encodeURIComponent(errorMessages[0]));
    }
  }

  next();
};

// Routes use both `validate` (bare, after the validator array) and
// `validate([...])`. Calling it bare as middleware must still end the chain.
const validate = (...args) => {
  const [first] = args;
  if (first && typeof first === 'object' && typeof first.header === 'function') {
    const [req, res, next] = args;
    return handleValidationErrors(req, res, next);
  }
  const validations = Array.isArray(first) ? first : [];
  return async (req, res, next) => {
    await Promise.all(validations.map(validation => validation.run(req)));
    handleValidationErrors(req, res, next);
  };
};
function validateExpense(req, res, next) {
  const { amount, description, category } = req.body;
  
  if (!amount || !description || !category) {
    return res.render('individualUser/expenses/add', {
      title: 'Add Expense',
      user: req.user,
      currentPage: 'expenses',
      formData: req.body,
      error: 'Amount, description, and category are required fields'
    });
  }

  const amountNum = parseFloat(amount);
  if (isNaN(amountNum) || amountNum <= 0) {
    return res.render('individualUser/expenses/add', {
      title: 'Add Expense',
      user: req.user,
      currentPage: 'expenses',
      formData: req.body,
      error: 'Amount must be a positive number'
    });
  }

  next();
}

module.exports = {
  handleValidationErrors,
  validate,
  validateExpense
};

